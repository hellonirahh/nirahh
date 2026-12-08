(function () {
  'use strict';

  // One shared fitting-room dialog for every entry point (homepage section,
  // product card and product page). The dialog itself is rendered once from
  // layout/theme.liquid via snippets/tryon-dialog.liquid; this file binds it
  // once and drives the full session/consent/upload/generation/result flow
  // (steps 25-26) plus Add to bag through Shopify's own Ajax cart endpoint
  // (step 27) — a separate commerce boundary from the nirahh-tryon proxy
  // client in tryon-api.js.

  var KEYS = {
    token: 'nirahh_tryon_session_token',
    id: 'nirahh_tryon_session_id',
    pending: 'nirahh_tryon_pending_product'
  };

  var REJECTION_MESSAGES = {
    UPLOAD_TOO_LARGE: 'Choose a smaller copy of this photo.',
    PHOTO_UNSUPPORTED: 'Choose a still photo, or export this image as a JPEG and try again.',
    PHOTO_STILL_REQUIRED: 'Choose a single still photo for your try-on.',
    PHOTO_DEVICE_LIMIT: 'This photo is too large for your browser to prepare. Export a smaller JPEG and try again.',
    PHOTO_EXPORT_JPEG: "We couldn't open this photo. Export it as a JPEG and try again.",
    PHOTO_DECODER_UNAVAILABLE: "We couldn't load what's needed to open this photo. Check your connection and try again, or choose a JPEG.",
    PHOTO_UNSUITABLE: "We couldn't use that photo. Make sure your face and full body are clearly visible in good light."
  };

  var JOB_FAILURE_MESSAGES = {
    GENERATION_FAILED: "We couldn't create your preview. Try again.",
    PROVIDER_BUSY: "The preview service is busy right now. Please try again in a moment.",
    OUTCOME_UNKNOWN: "We couldn't confirm what happened with that preview."
  };

  // ---- sessionStorage with an in-memory fallback if storage is denied ----
  function makeStore() {
    var memory = {};
    var usable = true;
    try {
      window.sessionStorage.setItem('__nirahh_probe__', '1');
      window.sessionStorage.removeItem('__nirahh_probe__');
    } catch (e) {
      usable = false;
    }
    return {
      get: function (key) {
        if (usable) {
          try { return window.sessionStorage.getItem(key); } catch (e) { /* fall through */ }
        }
        return Object.prototype.hasOwnProperty.call(memory, key) ? memory[key] : null;
      },
      set: function (key, value) {
        if (usable) {
          try { window.sessionStorage.setItem(key, value); return; } catch (e) { /* fall through */ }
        }
        memory[key] = value;
      },
      remove: function (key) {
        if (usable) {
          try { window.sessionStorage.removeItem(key); } catch (e) { /* fall through */ }
        }
        delete memory[key];
      }
    };
  }

  var store = makeStore();

  function randomUUID() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    // RFC 4122-shaped fallback for environments without crypto.randomUUID.
    var bytes = new Uint8Array(16);
    (window.crypto || { getRandomValues: function (a) { for (var i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256); return a; } }).getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = Array.prototype.map.call(bytes, function (b) { return b.toString(16).padStart(2, '0'); });
    return hex.slice(0, 4).join('') + '-' + hex.slice(4, 6).join('') + '-' + hex.slice(6, 8).join('') + '-' + hex.slice(8, 10).join('') + '-' + hex.slice(10, 16).join('');
  }

  function formatIST(iso) {
    try {
      return new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
    } catch (e) {
      return 'tonight';
    }
  }

  function jobKey(p) {
    return (p && p.productGid || '') + '|' + (p && p.variantGid || '');
  }

  // A multi-variant product page only keeps the clicked button's own
  // data-tryon-variant-gid attribute in sync with the option selected at
  // render time; resolve the live selection from its form at click time.
  function variantGidFor(button) {
    var form = button.closest('form');
    var input = form && form.querySelector('[name="id"]');
    if (input && input.value) return 'gid://shopify/ProductVariant/' + input.value;
    return button.dataset.tryonVariantGid || '';
  }

  function productFromButton(button) {
    return {
      productGid: button.dataset.tryonProductGid || '',
      variantGid: variantGidFor(button),
      title: button.dataset.tryonTitle || '',
      image: button.dataset.tryonImage || '',
      url: button.dataset.tryonUrl || ''
    };
  }

  // Shopify GIDs end in the same decimal numeric ID the Ajax cart endpoint
  // expects (gid://shopify/ProductVariant/987654321 -> "987654321"); no
  // separate lookup is needed in the theme.
  function numericIdFromGid(gid) {
    if (!gid) return null;
    var last = String(gid).split('/').pop();
    return /^\d+$/.test(last) ? last : null;
  }

  function initButtons(scope) {
    scope.querySelectorAll('[data-tryon-open]').forEach(function (button) {
      if (button.dataset.bound) return;
      button.dataset.bound = '1';
      button.addEventListener('click', function () {
        TryOn.openForProduct(productFromButton(button));
      });
    });
  }

  // ---- the dialog controller --------------------------------------------
  var TryOn = (function () {
    var dialog = null;
    var enabled = false;
    var config = { proxyPath: '', signedIn: false, loginUrl: '', previewThemeId: '', locale: 'en', cartRoot: '/', cartUrl: '/cart', heicDecoderUrl: '' };
    var api = null;
    var els = {};
    var session = { token: null, id: null, limits: null, consentVersion: null, featureEnabled: false, jobs: [], photos: [] };
    var product = null;
    var pendingFile = null;
    var pendingObjectUrl = null;
    var uploadId = null;
    var activeController = null;
    // Converts a chosen photo the browser cannot preview (HEIC outside Safari).
    var previewController = null;
    var generating = false;
    var capped = false;

    // Photo reuse (step 26's "selecting a second saree reuses the valid
    // photo"): 'new' shows the upload fields; 'reuse' shows a validated
    // photo_id already known for this session (from this page's own earlier
    // upload, or from session/resume's photos list) and skips straight to
    // Generate without a second upload.
    var photoMode = 'new';
    var reusablePhotoId = null;

    // One idempotency key per (product, variant) job attempt, stable across
    // a retried request but replaced once that attempt reaches a terminal
    // state, so a genuine user-requested retry is a new job as the contract
    // requires. Keyed in memory only; never persisted, since recovery after
    // a reload uses session/resume's own jobs list instead (server state is
    // authoritative, matching "resume from the server's persisted state").
    var pendingJobs = {};
    var currentJobId = null;
    var jobPollToken = 0;
    // When the current job's server deadline passes (epoch ms).
    var jobDeadlineAt = 0;
    // The status of the displayed result owns its original photo and variant.
    var readyJob = null;
    // Keep the terminal job so an explicit retry can reuse its original.
    var retryJob = null;

    function readConfig() {
      var node = document.getElementById('tryonConfig');
      if (!node) return null;
      try { return JSON.parse(node.textContent); } catch (e) { return null; }
    }

    function cacheElements() {
      els = {
        saree: document.getElementById('tryonSaree'),
        sareeImage: document.getElementById('tryonSareeImage'),
        sareeTitle: document.getElementById('tryonSareeTitle'),
        signin: document.getElementById('tryonSignin'),
        signinBtn: document.getElementById('tryonSigninBtn'),
        photo: document.getElementById('tryonPhoto'),
        reuse: document.getElementById('tryonReuse'),
        useDifferentPhoto: document.getElementById('tryonUseDifferentPhoto'),
        uploadFields: document.getElementById('tryonUploadFields'),
        preview: document.getElementById('tryonPreview'),
        previewCaption: document.getElementById('tryonPreviewCaption'),
        file: document.getElementById('tryonFile'),
        consent: document.getElementById('tryonConsent'),
        progress: document.getElementById('tryonProgress'),
        stage: document.getElementById('tryonStage'),
        changePhoto: document.getElementById('tryonChangePhoto'),
        generate: document.getElementById('tryonGenerate'),
        counters: document.getElementById('tryonCounters'),
        notice: document.getElementById('tryonNotice'),
        create: document.getElementById('tryonCreate'),
        createImg: document.getElementById('tryonCreateImg'),
        counterChip: document.getElementById('tryonCounterChip'),
        createStage: document.getElementById('tryonCreateStage'),
        steps: document.getElementById('tryonSteps'),
        bar: document.getElementById('tryonBar'),
        elapsed: document.getElementById('tryonElapsed'),
        cancelJob: document.getElementById('tryonCancelJob'),
        continueShopping: document.getElementById('tryonContinueShopping'),
        tryAgain: document.getElementById('tryonTryAgain'),
        retryPhoto: document.getElementById('tryonRetryPhoto'),
        earlierPreview: document.getElementById('tryonEarlierPreview'),
        ready: document.getElementById('tryonReady'),
        anotherBlouse: document.getElementById('tryonAnotherBlouse'),
        blouseConfirm: document.getElementById('tryonBlouseConfirm'),
        blouseCost: document.getElementById('tryonBlouseCost'),
        keepPreview: document.getElementById('tryonKeepPreview'),
        confirmBlouse: document.getElementById('tryonConfirmBlouse'),
        resultImg: document.getElementById('tryonResultImg'),
        toggleOriginal: document.getElementById('tryonToggleOriginal'),
        togglePreview: document.getElementById('tryonTogglePreview'),
        download: document.getElementById('tryonDownload'),
        deleteBtn: document.getElementById('tryonDelete'),
        addToBag: document.getElementById('tryonAddToBag'),
        expired: document.getElementById('tryonExpired'),
        startNew: document.getElementById('tryonStartNew')
      };
    }

    function bindDialog() {
      var node = document.getElementById('tryOnModal');
      if (!node) return null;
      if (!node.dataset.tryonBound) {
        node.dataset.tryonBound = '1';
        dialog = node;
        config = readConfig() || config;
        enabled = !!document.getElementById('tryonConfig');
        api = enabled && window.NirahhTryOnAPI ? window.NirahhTryOnAPI.client(config.proxyPath) : null;
        cacheElements();

        // dialog.js's own Escape/backdrop/close-button listeners call its
        // closure-local setOpen directly, never through node._nirahhSetOpen,
        // so reacting only when we ourselves call it would miss most closes.
        // A MutationObserver on [hidden] catches every close (and open)
        // regardless of which code path triggered it.
        node._nirahhSetOpen = window.NirahhDialog(node);
        new MutationObserver(function () { onOpenChange(!node.hidden); })
          .observe(node, { attributes: true, attributeFilter: ['hidden'] });

        if (enabled) wireStaticHandlers();
        restorePendingIfSignedIn();

        // Abort any in-flight request on real navigation; dialog close
        // (onOpenChange above) already aborts for the dismiss case, but a
        // same-tab navigation away does not toggle the modal's hidden
        // attribute first.
        window.addEventListener('pagehide', function () {
          if (activeController) activeController.abort();
        });
      }
      return dialog;
    }

    function wireStaticHandlers() {
      if (els.file) els.file.addEventListener('change', onFileChange);
      if (els.consent) els.consent.addEventListener('change', updateGenerateEnabled);
      if (els.changePhoto) els.changePhoto.addEventListener('click', onChangePhotoClick);
      if (els.useDifferentPhoto) els.useDifferentPhoto.addEventListener('click', onUseDifferentPhotoClick);
      if (els.generate) els.generate.addEventListener('click', onGenerateClick);
      if (els.signinBtn) els.signinBtn.addEventListener('click', onSigninClick);
      if (els.cancelJob) els.cancelJob.addEventListener('click', onCancelJobClick);
      if (els.continueShopping) els.continueShopping.addEventListener('click', function () { dialog._nirahhSetOpen(false); });
      if (els.tryAgain) els.tryAgain.addEventListener('click', onTryAgainClick);
      if (els.retryPhoto) els.retryPhoto.addEventListener('click', chooseRetryPhoto);
      if (els.earlierPreview) els.earlierPreview.addEventListener('click', function () { openForProduct(product); });
      if (els.anotherBlouse) els.anotherBlouse.addEventListener('click', function () {
        setBlouseConfirmation(els.blouseConfirm.hidden);
        if (!els.blouseConfirm.hidden) els.keepPreview.focus();
      });
      if (els.keepPreview) els.keepPreview.addEventListener('click', function () {
        setBlouseConfirmation(false);
        els.anotherBlouse.focus();
      });
      if (els.confirmBlouse) els.confirmBlouse.addEventListener('click', onConfirmBlouse);
      if (els.toggleOriginal) els.toggleOriginal.addEventListener('click', function () { setComparison('original'); });
      if (els.togglePreview) els.togglePreview.addEventListener('click', function () { setComparison('preview'); });
      if (els.download) els.download.addEventListener('click', onDownloadClick);
      if (els.deleteBtn) els.deleteBtn.addEventListener('click', onDeleteClick);
      if (els.addToBag) els.addToBag.addEventListener('click', onAddToBagClick);
      if (els.startNew) els.startNew.addEventListener('click', function () { if (product) openForProduct(product); });
    }

    function onOpenChange(show) {
      if (show) return;
      generating = false;
      stopElapsed();
      if (activeController) { activeController.abort(); activeController = null; }
      // Dismissing the dialog pauses client-side polling only; the job
      // keeps running server-side (3.2 Create states) and is recovered from
      // session/resume's jobs list the next time this product is opened.
      jobPollToken++;
    }

    function newAbortController() {
      if (activeController) activeController.abort();
      activeController = new AbortController();
      return activeController;
    }

    // Until a response carries the job's deadline_at, assume the longest a
    // job may run, counted from now.
    function beginJobPollSequence() {
      jobDeadlineAt = Date.now() + ((session.limits && session.limits.max_job_seconds) || 180) * 1000;
      return ++jobPollToken;
    }

    function trackJobDeadline(data) {
      var at = Date.parse(data && data.deadline_at);
      if (at) jobDeadlineAt = at;
    }

    // ---- panel rendering --------------------------------------------------
    function showPanel(name) {
      if (els.signin) els.signin.hidden = name !== 'signin';
      if (els.photo) els.photo.hidden = name !== 'photo';
      if (els.create) els.create.hidden = name !== 'create';
      if (els.ready) els.ready.hidden = name !== 'ready';
      if (els.expired) els.expired.hidden = name !== 'expired';
      // The elapsed counter ticks on a timer; leaving the create panel
      // for any reason must stop it, or it keeps running behind a closed
      // dialog and resumes mid-count on the next job.
      if (name !== 'create') stopElapsed();
    }

    function renderSaree(p) {
      if (els.sareeTitle) els.sareeTitle.textContent = p.title || '';
      if (els.sareeImage) {
        if (p.image) { els.sareeImage.src = p.image; els.sareeImage.alt = p.title || ''; els.sareeImage.hidden = false; }
        else els.sareeImage.hidden = true;
      }
    }

    function hideNotice() { if (els.notice) { els.notice.hidden = true; els.notice.textContent = ''; } }
    function showNotice(message, urgency) {
      if (!els.notice) return;
      els.notice.hidden = false;
      els.notice.textContent = message;
      els.notice.setAttribute('aria-live', urgency === 'assertive' ? 'assertive' : 'polite');
    }

    function setStage(text) {
      if (!els.stage) return;
      if (!text) { els.stage.hidden = true; els.stage.textContent = ''; return; }
      els.stage.hidden = false;
      els.stage.textContent = text;
    }
    function clearStage() { setStage(null); }

    // Only stages the backend really passes through are shown. The photo
    // check finishes before a job exists, so on this panel it is already
    // done; queued, processing and the (currently unused) checking state all
    // read as the one model step, rather than a "Waiting to start" stage
    // that only measured the dispatcher, or a "Checking the result" stage
    // the backend never entered.
    function stageText(stage) {
      if (stage === 'queued' || stage === 'creating' || stage === 'checking') return 'Creating your preview\u2026';
      // The model service declined for capacity and the worker is resending
      // the same request within the job's deadline. Still the model step.
      if (stage === 'retrying') return "The preview service is busy right now, so we're trying again automatically. This can take a minute or two.";
      return null;
    }
    function displayStage(stage) {
      return stageText(stage) ? 'creating' : null;
    }
    var STAGE_ORDER = ['photo', 'creating', 'ready'];
    var elapsedTimer = null;
    var elapsedFrom = 0;

    function renderElapsed() {
      if (!els.elapsed) return;
      var seconds = Math.max(0, Math.round((Date.now() - elapsedFrom) / 1000));
      els.elapsed.textContent = seconds + 's elapsed · previews usually take about a minute';
    }

    function startElapsed() {
      if (elapsedTimer) return;
      elapsedFrom = Date.now();
      renderElapsed();
      elapsedTimer = setInterval(renderElapsed, 1000);
    }

    function stopElapsed() {
      if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }
      if (els.elapsed) els.elapsed.textContent = '';
    }

    // A preview takes tens of seconds and the model reports no progress
    // of its own, so the dialog marks which stage is running rather than
    // showing a percentage it would have to invent.
    function setCreateStage(stage) {
      var index = STAGE_ORDER.indexOf(displayStage(stage));
      if (els.createStage) els.createStage.textContent = index === -1 ? '' : stageText(stage);
      if (els.steps) {
        var steps = els.steps.querySelectorAll('.tryon-step');
        for (var i = 0; i < steps.length; i++) {
          var at = STAGE_ORDER.indexOf(steps[i].getAttribute('data-stage'));
          steps[i].setAttribute('data-state',
            index === -1 ? 'idle' : at < index ? 'done' : at === index ? 'active' : 'idle');
        }
        els.steps.hidden = index === -1;
      }
      if (els.bar) els.bar.hidden = index === -1;
      // The shimmer over the photo means "still working"; a failure notice
      // shown in this same panel must not keep it moving.
      if (els.create) els.create.dataset.working = index === -1 ? 'false' : 'true';
      if (els.cancelJob) els.cancelJob.hidden = index === -1;
      if (els.earlierPreview) els.earlierPreview.hidden = true;
      hideRetryControls();
      if (index === -1) stopElapsed(); else startElapsed();
    }
    function hideRetryControls() {
      if (els.tryAgain) els.tryAgain.hidden = true;
      if (els.retryPhoto) els.retryPhoto.hidden = true;
    }

    function showProgress(loaded, total) {
      if (!els.progress) return;
      els.progress.hidden = false;
      els.progress.max = total || 100;
      els.progress.value = loaded || 0;
      setStage(null);
    }
    function hideProgress() { if (els.progress) els.progress.hidden = true; }

    function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

    // Lead with what the shopper can actually spend. Showing the session
    // and account-day remainders side by side read as "2 attempts left
    // this session \u00b7 0 left today", which offered attempts that did not
    // exist. effective_remaining_generations is the lesser of the two and
    // is the only number that governs whether Generate works.
    // The chip over the photo carries the short form of the same number;
    // #tryonCounters stays the full, announced line.
    function setCounterChip(text) {
      if (!els.counterChip) return;
      els.counterChip.textContent = text || '';
      els.counterChip.hidden = !text;
    }

    function renderCounters() {
      if (!els.counters || !session.limits) return;
      var l = session.limits;
      els.counters.hidden = false;

      if (l.exempt_from_limits) {
        els.counters.textContent = 'Unlimited previews on this account';
        setCounterChip('Unlimited previews');
        return;
      }

      var effective = typeof l.effective_remaining_generations === 'number'
        ? l.effective_remaining_generations
        : Math.min(l.remaining_generations, l.account_generations_remaining_today);

      if (effective <= 0) {
        // Say which allowance ran out, account-day first (PRD 3.3).
        els.counters.textContent = l.account_generations_remaining_today <= 0
          ? 'No previews left today'
          : 'No previews left in this session';
        setCounterChip(els.counters.textContent);
        return;
      }
      setCounterChip(plural(effective, 'preview') + ' left');

      // Only mention the day's remainder when it is the tighter of the
      // two, so the line never advertises more than `effective`.
      var text = plural(effective, 'preview') + ' left';
      if (l.account_generations_remaining_today > effective) {
        text += ' in this session \u00b7 ' + l.account_generations_remaining_today + ' left today';
      } else {
        text += ' today';
      }
      els.counters.textContent = text;
    }

    // The daily allowance is the server's number, not a literal: it was
    // hard-coded as 5 here after the account-day allowance had moved to 6.
    function dailyLimitMessage(limits) {
      var max = limits && limits.max_generations_per_account_per_day;
      var used = typeof max === 'number' && max > 0 ? "today's " + plural(max, 'preview') : "today's previews";
      var when = limits && limits.account_quota_resets_at ? formatIST(limits.account_quota_resets_at) : null;
      return "You've used " + used + ' across your account.' + (when ? ' More open at ' + when + ' tonight.' : ' More open tonight.');
    }

    // Server-authoritative limits drive both the counters line and whether
    // Generate stays enabled; local state is never authoritative (3.3).
    // Account-day exhaustion is shown ahead of session exhaustion when both
    // are true.
    function applyLimits(limits) {
      if (!limits) return;
      session.limits = limits;
      renderCounters();
      capped = limits.effective_remaining_generations <= 0;
      updateGenerateEnabled();
      if (capped) hideRetryControls();
      if (capped && els.anotherBlouse) {
        els.anotherBlouse.hidden = true;
        setBlouseConfirmation(false);
      }
      if (capped) {
        if (limits.account_generations_remaining_today <= 0) {
          showNotice(dailyLimitMessage(limits), 'polite');
        } else {
          showNotice("You've used both previews for this session.", 'polite');
        }
      }
    }

    function updatePhotoModeView() {
      var reuse = photoMode === 'reuse' && !!reusablePhotoId;
      if (els.reuse) els.reuse.hidden = !reuse;
      if (els.uploadFields) els.uploadFields.hidden = reuse;
    }

    function resetPhotoPanel() {
      if (previewController) { previewController.abort(); previewController = null; }
      if (els.preview) els.preview.onerror = null;
      if (pendingObjectUrl) { URL.revokeObjectURL(pendingObjectUrl); pendingObjectUrl = null; }
      pendingFile = null;
      uploadId = null;
      if (els.preview) { els.preview.removeAttribute('src'); els.preview.hidden = true; }
      if (els.photo) delete els.photo.dataset.hasPhoto;
      if (els.previewCaption) els.previewCaption.hidden = true;
      if (els.changePhoto) els.changePhoto.hidden = true;
      if (els.consent) els.consent.checked = false;
      if (els.file) els.file.value = '';
      hideProgress();
      clearStage();
      updateGenerateEnabled();
    }

    function resetForNewAttempt() {
      showPanel('photo');
      updatePhotoModeView();
      setPhotoControlsDisabled(false);
      clearStage();
      readyJob = null;
      if (els.addToBag) els.addToBag.disabled = true;
    }

    function clearAllImages() {
      if (pendingObjectUrl) { URL.revokeObjectURL(pendingObjectUrl); pendingObjectUrl = null; }
      pendingFile = null;
      if (els.preview) { els.preview.removeAttribute('src'); els.preview.hidden = true; }
      if (els.resultImg) { els.resultImg.removeAttribute('src'); els.resultImg.setAttribute('alt', ''); }
      setCreateImage(null);
      readyJob = null;
      if (els.addToBag) els.addToBag.disabled = true;
      reusablePhotoId = null;
      photoMode = 'new';
    }

    function setPhotoControlsDisabled(disabled) {
      if (els.file) els.file.disabled = disabled;
      if (els.consent) els.consent.disabled = disabled;
      if (els.changePhoto) els.changePhoto.disabled = disabled;
      if (els.useDifferentPhoto) els.useDifferentPhoto.disabled = disabled;
      if (els.generate) els.generate.disabled = disabled || capped || !canGenerate();
    }

    function canGenerate() {
      if (!session.token) return false;
      if (photoMode === 'reuse') return !!reusablePhotoId;
      return !!(pendingFile && els.consent && els.consent.checked);
    }
    function updateGenerateEnabled() {
      if (els.generate) els.generate.disabled = capped || !canGenerate();
    }

    function photoOptions() { return { heicDecoderUrl: config.heicDecoderUrl || '' }; }

    function onFileChange() {
      var file = els.file.files && els.file.files[0];
      if (!file) return;
      if (previewController) { previewController.abort(); previewController = null; }
      hideNotice();
      showSelectedPhoto(file);
      // A browser that cannot open HEIC cannot preview it either. Convert the
      // photo once now; the JPEG becomes both the preview and the upload.
      if (els.preview) els.preview.onerror = function () { convertSelectedPhoto(file); };
    }

    function showSelectedPhoto(file) {
      if (pendingObjectUrl) URL.revokeObjectURL(pendingObjectUrl);
      pendingFile = file;
      pendingObjectUrl = URL.createObjectURL(file);
      if (els.preview) { els.preview.onerror = null; els.preview.src = pendingObjectUrl; els.preview.hidden = false; }
      if (els.photo) els.photo.dataset.hasPhoto = '1';
      if (els.previewCaption) els.previewCaption.hidden = false;
      if (els.changePhoto) els.changePhoto.hidden = false;
      updateGenerateEnabled();
    }

    function convertSelectedPhoto(original) {
      if (pendingFile !== original || !els.preview) return;
      els.preview.onerror = null;
      var controller = previewController = new AbortController();
      // Try it on waits for the converted copy instead of decoding twice.
      pendingFile = null;
      els.preview.hidden = true;
      updateGenerateEnabled();
      setStage('Preparing your photo\u2026');
      window.NirahhTryOnPhoto.prepare(original, session.limits, controller.signal, photoOptions()).then(function (prepared) {
        if (controller.signal.aborted) return;
        previewController = null;
        clearStage();
        showSelectedPhoto(prepared);
      }, function (err) {
        if (controller.signal.aborted || err.name === 'AbortError') return;
        previewController = null;
        clearStage();
        handleError(err);
      });
    }

    function onChangePhotoClick() { resetPhotoPanel(); }

    function onUseDifferentPhotoClick() {
      photoMode = 'new';
      reusablePhotoId = null;
      updatePhotoModeView();
      updateGenerateEnabled();
    }

    // Build the path the shopper comes back to after signing in. Shopify's
    // new customer accounts only accept a relative path here, so the return
    // always lands on the store's primary domain. On a preview that means
    // the published theme, which has no try-on -- so when this is not the
    // published theme the path has to carry preview_theme_id to get back
    // into the same draft.
    function signinReturnPath() {
      var path = window.location.pathname;
      var params = new URLSearchParams(window.location.search);
      if (config.previewThemeId) params.set('preview_theme_id', config.previewThemeId);
      var query = params.toString();
      return query ? path + '?' + query : path;
    }

    function onSigninClick() {
      if (!product) return;
      store.set(KEYS.pending, JSON.stringify(product));
      var href = els.signinBtn.getAttribute('href') || config.loginUrl || '/account/login';
      // routes.storefront_login_url already carries locale, ui_hint and
      // region_country; keep them. set() replaces any return_to from a
      // previous click rather than appending a second one.
      var parts = href.split('?');
      var params = new URLSearchParams(parts[1] || '');
      params.set('return_to', signinReturnPath());
      els.signinBtn.setAttribute('href', parts[0] + '?' + params.toString());
    }

    // ---- session lifecycle --------------------------------------------
    function startSession(signal) {
      return api.sessionStart({ client_request_id: randomUUID(), locale: config.locale || 'en' }, signal);
    }

    function ensureSession(signal) {
      var token = store.get(KEYS.token);
      var attempt = token ? api.sessionResume({ session_token: token }, signal) : startSession(signal);
      return attempt.catch(function (err) {
        var identityStale = token && (err.code === 'SESSION_INVALID' || err.code === 'SESSION_EXPIRED' ||
          err.httpStatus === 404 || err.httpStatus === 410);
        if (!identityStale) throw err;
        store.remove(KEYS.token);
        store.remove(KEYS.id);
        return startSession(signal);
      }).then(function (data) {
        session.token = data.session_token || token;
        session.id = data.session_id;
        session.limits = data.limits;
        session.consentVersion = data.consent_version;
        session.featureEnabled = data.feature_enabled;
        session.jobs = data.jobs || [];
        session.photos = data.photos || [];
        if (session.token) store.set(KEYS.token, session.token);
        if (session.id) store.set(KEYS.id, session.id);
        return session;
      });
    }

    function checkEligibility(signal) {
      if (!product || !product.productGid || !product.variantGid) return Promise.resolve(null);
      return api.eligibility({
        session_token: session.token,
        items: [{ product_gid: product.productGid, variant_gid: product.variantGid }]
      }, signal).then(function (data) { return (data.items || [])[0] || null; });
    }

    function restorePendingIfSignedIn() {
      var raw = store.get(KEYS.pending);
      if (!raw) return;
      store.remove(KEYS.pending);
      if (!enabled || !config.signedIn) return;
      var pending;
      try { pending = JSON.parse(raw); } catch (e) { return; }
      openForProduct(pending);
    }

    // A resumed job still running or already ready can be shown again
    // without a new upload or a new job (F07, and the "dismissing the
    // dialog keeps the job recoverable" verify condition). After a withheld
    // preview we still prefer the shopper's previous ready result on reopen.
    function latestProductJob(jobsList, p, resumableOnly) {
      if (!jobsList || !p) return null;
      for (var i = jobsList.length - 1; i >= 0; i--) {
        var j = jobsList[i];
        if (j.product_gid === p.productGid && j.variant_gid === p.variantGid &&
            (!resumableOnly || j.status === 'queued' || j.status === 'processing' || j.status === 'checking' || j.status === 'ready')) {
          return j;
        }
      }
      return null;
    }

    // ---- upload flow -----------------------------------------------------
    function pollUploadStatus(afterMs, signal) {
      return new Promise(function (resolve, reject) {
        function waitUntilVisible(cb) {
          if (!document.hidden) { cb(); return; }
          document.addEventListener('visibilitychange', function handler() {
            if (!document.hidden) { document.removeEventListener('visibilitychange', handler); cb(); }
          });
        }
        function tick(delay) {
          waitUntilVisible(function () {
            if (signal.aborted) return;
            api.uploadStatus({ session_token: session.token, upload_id: uploadId }, signal).then(function (data) {
              if (data.status === 'pending' || data.status === 'validating') {
                setStage(data.status === 'pending' ? 'Uploading your photo\u2026' : 'Checking your photo\u2026');
                setTimeout(function () { tick(data.poll_after_ms || delay); }, Math.min(data.poll_after_ms || delay, 8000));
              } else {
                resolve(data);
              }
            }).catch(reject);
          });
        }
        tick(afterMs || 1500);
      });
    }

    function showRejected(reason) {
      resetPhotoPanel();
      showNotice(REJECTION_MESSAGES[reason] || "We couldn't use that photo. Choose another one.", 'assertive');
    }

    function handleError(err) {
      if (err.limits) applyLimits(err.limits);
      if (err.code === 'CUSTOMER_LOGIN_REQUIRED' || err.code === 'SESSION_INVALID' || err.code === 'SESSION_EXPIRED') {
        store.remove(KEYS.token);
        store.remove(KEYS.id);
        showPanel('signin');
        return;
      }
      if (err.code === 'CONSENT_REQUIRED') { showNotice('Please check the consent box before continuing.', 'polite'); return; }
      if (REJECTION_MESSAGES[err.code]) {
        showRejected(err.code);
        return;
      }
      if (err.code === 'JOB_LIMIT_REACHED') { showNotice('Another preview is being created right now. Try again in a moment.', 'polite'); return; }
      if (err.code === 'SESSION_GENERATION_LIMIT_REACHED') { showNotice("You've used both previews for this session.", 'polite'); return; }
      if (err.code === 'ACCOUNT_DAILY_GENERATION_LIMIT_REACHED') {
        showNotice(dailyLimitMessage(err.limits), 'polite');
        return;
      }
      if (JOB_FAILURE_MESSAGES[err.code]) { showNotice(JOB_FAILURE_MESSAGES[err.code], 'assertive'); return; }
      showNotice(err.message || 'Something went wrong. Please try again.', 'assertive');
    }

    // ---- job creation, polling and results --------------------------------
    function ensureIdempotencyKey(key) {
      var rec = pendingJobs[key];
      if (rec && rec.idempotencyKey && !rec.terminal) return rec.idempotencyKey;
      var k = randomUUID();
      pendingJobs[key] = { idempotencyKey: k, terminal: false };
      return k;
    }
    function markJobTerminal(key) { if (pendingJobs[key]) pendingJobs[key].terminal = true; }

    var POLL_GRACE_MS = 30000;
    var POLL_BACKOFF_MAX_MS = 8000;

    // A failed status read says nothing about the job, which keeps running
    // server-side. On a phone, one of the dozens of reads a preview needs
    // can drop or meet a non-JSON proxy page, so read again with backoff
    // until the job's deadline, plus a grace, has passed. A successful read
    // resets the backoff to the server's poll_after_ms.
    function retryJobPoll(token, err, lastDelayMs) {
      if (!err.retryable || Date.now() >= jobDeadlineAt + POLL_GRACE_MS) return false;
      var base = lastDelayMs || 1000;
      scheduleJobPoll(token, Math.max(err.retryAfterMs || 0, base, Math.min(base * 2, POLL_BACKOFF_MAX_MS)));
      return true;
    }

    // The job is no longer being followed, so stop showing it as working.
    function stopJobPoll(err) {
      setCreateStage(null);
      handleError(err);
    }

    function scheduleJobPoll(token, delayMs) {
      var delay = delayMs || 3000;
      function waitUntilVisible(cb) {
        if (!document.hidden) { cb(); return; }
        document.addEventListener('visibilitychange', function handler() {
          if (!document.hidden) { document.removeEventListener('visibilitychange', handler); cb(); }
        });
      }
      setTimeout(function () {
        if (token !== jobPollToken) return;
        waitUntilVisible(function () {
          if (token !== jobPollToken) return;
          var controller = newAbortController();
          api.jobStatus({ session_token: session.token, job_id: currentJobId }, controller.signal).then(function (data) {
            if (token !== jobPollToken) return;
            handleJobStatus(data, token);
          }).catch(function (err) {
            if (err.name === 'AbortError' || token !== jobPollToken) return;
            if (!retryJobPoll(token, err, delay)) stopJobPoll(err);
          });
        });
      }, delay);
    }

    // Single place that renders every JobState this dialog can see, whether
    // it arrived from a fresh create, a poll tick, or resuming a job found
    // in session/resume's list. Never overlaps with another in-flight poll
    // for a superseded sequence (the token check above and in every caller).
    function handleJobStatus(data, token) {
      if (token !== jobPollToken) return;
      trackJobDeadline(data);
      currentJobId = data.job_id;
      retryJob = null;
      // Resume supplies jobs oldest first. Keep that order after local
      // admissions too, including a retry that ended with a quality rejection.
      var known = session.jobs.find(function (j) { return j.job_id === data.job_id; });
      if (known) known.status = data.status;
      else session.jobs.push({ job_id: data.job_id, status: data.status, product_gid: data.product_gid, variant_gid: data.variant_gid });
      applyLimits(data.limits);
      var key = jobKey({ productGid: data.product_gid, variantGid: data.variant_gid });

      if (data.status === 'queued' || data.status === 'processing' || data.status === 'checking') {
        showPanel('create');
        if (!capped) hideNotice();
        if (els.createImg && els.createImg.hidden && data.original && (data.original.url || data.original.result_url)) {
          setCreateImage(data.original.url || data.original.result_url);
        }
        setCreateStage(data.stage);
        scheduleJobPoll(token, data.poll_after_ms);
        return;
      }

      markJobTerminal(key);

      if (data.status === 'ready') {
        // applyLimits above may have just shown the session/account-exhausted
        // notice for the attempt that produced this very result; keep it
        // beside the Ready panel rather than clobbering it (3.2's exhausted
        // rows: "Existing ready results ... remain active").
        if (!capped) hideNotice();
        renderReady(data);
        return;
      }
      if (data.status === 'cancelled') {
        if (!capped) hideNotice();
        resetForNewAttempt();
        return;
      }
      if (data.status === 'expired' && data.allowance_restored !== true) {
        clearAllImages();
        showPanel('expired');
        return;
      }
      showPanel('create');
      setCreateStage(null);
      if (data.status === 'quality_rejected' || data.allowance_restored === true) {
        retryJob = data;
        setCreateImage(data.original && data.original.url);
        var message = data.status === 'quality_rejected'
          ? 'The generated image changed too much to use as your preview.'
          : JOB_FAILURE_MESSAGES[data.error_code] || 'Your preview is unavailable.';
        if (data.allowance_restored === true && !data.limits.exempt_from_limits) {
          message += ' Your preview allowance was restored.';
        }
        if (data.retry_allowed && !capped && !data.limits.exempt_from_limits) message += ' Generating again may use one preview.';
        showNotice(message, 'polite');
        var earlier = latestProductJob(session.jobs, product, true);
        if (els.earlierPreview) els.earlierPreview.hidden = !earlier || earlier.status !== 'ready';
        if (els.retryPhoto) els.retryPhoto.hidden = !(data.original && data.original.photo_id && data.retry_allowed && !capped);
      } else if (data.retry_allowed || !capped) {
        showNotice(JOB_FAILURE_MESSAGES[data.error_code] || 'Something went wrong. Please try again.', 'assertive');
      }
      if (els.tryAgain) {
        els.tryAgain.hidden = !data.retry_allowed || capped;
        els.tryAgain.textContent = 'Try again';
        if (retryJob) els.tryAgain.textContent = data.original && data.original.photo_id ? 'Generate again' : 'Choose a photo';
      }
    }

    function renderReady(data) {
      readyJob = data;
      showPanel('ready');
      setComparison('preview');
      if (els.addToBag) els.addToBag.disabled = !numericIdFromGid(data.variant_gid);
      setBlouseConfirmation(false);
      if (els.anotherBlouse) els.anotherBlouse.hidden = !canRepeatReady();
    }

    function canRepeatReady() {
      return readyJob && readyJob.retry_allowed && !capped && readyJob.original && readyJob.original.photo_id &&
        product && readyJob.product_gid === product.productGid && readyJob.variant_gid === product.variantGid;
    }

    function setBlouseConfirmation(open) {
      if (!els.blouseConfirm) return;
      els.blouseConfirm.hidden = !open;
      els.anotherBlouse.setAttribute('aria-expanded', String(open));
      if (open) els.blouseCost.textContent = session.limits.exempt_from_limits
        ? 'Generate this saree with another blouse design? Your account has unlimited previews.'
        : 'Trying this saree with another blouse design uses one more preview from this session.';
    }

    function onConfirmBlouse() {
      if (generating || els.blouseConfirm.hidden || !canRepeatReady()) return;
      generating = true;
      reusablePhotoId = readyJob.original.photo_id;
      photoMode = 'reuse';
      setBlouseConfirmation(false);
      submitJob(reusablePhotoId, readyJob);
      if (els.continueShopping) els.continueShopping.focus();
    }

    function setComparison(which) {
      var usingOriginal = which === 'original';
      if (els.toggleOriginal) els.toggleOriginal.setAttribute('aria-pressed', String(usingOriginal));
      if (els.togglePreview) els.togglePreview.setAttribute('aria-pressed', String(!usingOriginal));
      var asset = readyJob && (usingOriginal ? readyJob.original : readyJob.result);
      if (!els.resultImg || !asset) return;
      els.resultImg.src = asset.url || asset.result_url;
      els.resultImg.alt = usingOriginal ? 'Your original photo' : (asset.label || 'Your AI styling preview');
    }

    // The generating view shows the shopper's own photo: the local file
    // they just chose, or the server's authorized original for a reused
    // photo or a resumed job. With neither, the hero stays a plain panel.
    function setCreateImage(url) {
      if (!els.createImg) return;
      if (url) { els.createImg.src = url; els.createImg.hidden = false; }
      else { els.createImg.removeAttribute('src'); els.createImg.hidden = true; }
    }

    function submitJob(photoId, previousJob) {
      var key = jobKey(product);
      // Each server job has its own UUID. Two confirmations based on the
      // same last job (even across tabs or a lost response) are one repeat.
      // A later terminal attempt supplies a new key, including after failure.
      var idempotencyKey = previousJob ? latestProductJob(session.jobs, product, false).job_id : ensureIdempotencyKey(key);
      var token = beginJobPollSequence();
      currentJobId = null;
      showPanel('create');
      hideNotice();
      // A revisited result's signed URL may have expired. The new job's
      // status supplies a fresh original for its progress panel.
      setCreateImage(previousJob ? null : pendingObjectUrl);
      setCreateStage('queued');
      var controller = newAbortController();
      var pollAfterMs;
      api.createJob({
        session_token: session.token,
        photo_id: photoId,
        product_gid: product.productGid,
        variant_gid: product.variantGid,
        idempotency_key: idempotencyKey
      }, controller.signal).then(function (accepted) {
        if (token !== jobPollToken) return;
        currentJobId = accepted.job_id;
        trackJobDeadline(accepted);
        pollAfterMs = accepted.poll_after_ms;
        applyLimits(accepted.limits);
        var c2 = newAbortController();
        return api.jobStatus({ session_token: session.token, job_id: accepted.job_id }, c2.signal);
      }).then(function (full) {
        if (token !== jobPollToken) return;
        generating = false;
        handleJobStatus(full, token);
      }).catch(function (err) {
        if (token !== jobPollToken) return;
        generating = false;
        if (err.name === 'AbortError') return;
        if (previousJob) {
          if (currentJobId && err.retryable) {
            showNotice('Your preview has started. Checking its progress…', 'polite');
            scheduleJobPoll(token);
            return;
          }
          handleJobStatus(previousJob, token);
          handleError(err);
          return;
        }
        // An accepted job runs server-side whatever happened to the read
        // that followed, so keep polling it rather than offer a new attempt.
        if (currentJobId && retryJobPoll(token, err, pollAfterMs)) return;
        if (err.code === 'JOB_LIMIT_REACHED') {
          if (err.limits) applyLimits(err.limits);
          resetForNewAttempt();
          showNotice('Another preview is being created right now. Try again in a moment.', 'polite');
          return;
        }
        resetForNewAttempt();
        handleError(err);
      });
    }

    function onGenerateClick() {
      if (generating || capped || !canGenerate()) return;
      generating = true;
      hideNotice();
      setPhotoControlsDisabled(true);

      if (photoMode === 'reuse' && reusablePhotoId) {
        submitJob(reusablePhotoId);
        return;
      }

      var file = pendingFile;
      var controller = newAbortController();
      setStage('Preparing your photo…');

      api.sessionActivity({ session_token: session.token, action: 'generate' }, controller.signal).catch(function () {});

      window.NirahhTryOnPhoto.prepare(file, session.limits, controller.signal, photoOptions()).then(function (prepared) {
        if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        file = prepared;
        showProgress(0, 100);
        return api.uploadPrepare({
          session_token: session.token,
          filename: file.name,
          content_type: file.type,
          size_bytes: file.size,
          consent_version: session.consentVersion,
          accepted_self_adult_processing: true
        }, controller.signal);
      }).then(function (ticket) {
        uploadId = ticket.upload_id;
        return api.uploadFile(ticket, file, function (loaded, total) { showProgress(loaded, total); });
      }).then(function () {
        hideProgress();
        setStage('Checking your photo\u2026');
        return api.uploadComplete({ session_token: session.token, upload_id: uploadId }, controller.signal);
      }).then(function (accepted) {
        // Validation usually finishes inside uploads/complete, which then
        // reports the outcome itself; only an unfinished one needs polling.
        if (accepted.status === 'ready' || accepted.status === 'rejected') return accepted;
        return pollUploadStatus(accepted.poll_after_ms, controller.signal);
      }).then(function (statusData) {
        clearStage();
        if (statusData.status === 'ready') {
          reusablePhotoId = statusData.photo_id;
          photoMode = 'reuse';
          submitJob(statusData.photo_id);
        } else if (statusData.status === 'rejected') {
          generating = false;
          showRejected(statusData.reason);
          setPhotoControlsDisabled(false);
        } else if (statusData.status === 'expired') {
          generating = false;
          resetPhotoPanel();
          showNotice('That upload expired. Choose your photo again.', 'polite');
          setPhotoControlsDisabled(false);
        }
      }).catch(function (err) {
        generating = false;
        if (err.name === 'AbortError') return;
        handleError(err);
        setPhotoControlsDisabled(false);
      });
    }

    function onCancelJobClick() {
      if (!currentJobId) return;
      var jobId = currentJobId;
      var controller = newAbortController();
      els.cancelJob.disabled = true;
      api.jobCancel({ session_token: session.token, job_id: jobId }, controller.signal).then(function (data) {
        els.cancelJob.disabled = false;
        currentJobId = null;
        applyLimits(data.limits);
        if (!capped) hideNotice();
        resetForNewAttempt();
      }).catch(function (err) {
        els.cancelJob.disabled = false;
        if (err.name === 'AbortError') return;
        handleError(err);
      });
    }

    function onTryAgainClick() {
      if (generating || capped || els.tryAgain.hidden) return;
      if (retryJob && retryJob.original && retryJob.original.photo_id) {
        generating = true;
        reusablePhotoId = retryJob.original.photo_id;
        photoMode = 'reuse';
        submitJob(reusablePhotoId, retryJob);
        return;
      }
      if (retryJob) {
        chooseRetryPhoto();
        return;
      }
      hideNotice();
      hideRetryControls();
      resetForNewAttempt();
    }

    function chooseRetryPhoto() {
      if (generating || capped || !retryJob) return;
      retryJob = null;
      reusablePhotoId = null;
      photoMode = 'new';
      resetPhotoPanel();
      hideNotice();
      resetForNewAttempt();
      if (els.file) els.file.focus();
    }

    // Refreshes the signed result link through an authorized status read
    // (never constructed or reused locally past its 60-second validity)
    // immediately before triggering the browser download.
    function onDownloadClick() {
      if (!currentJobId) return;
      var controller = newAbortController();
      api.jobStatus({ session_token: session.token, job_id: currentJobId }, controller.signal).then(function (data) {
        if (!data.result || !readyJob || readyJob.job_id !== data.job_id) return;
        readyJob.original = data.original || readyJob.original;
        readyJob.result = data.result;
        var a = document.createElement('a');
        a.href = data.result.result_url;
        a.download = 'nirahh-preview.jpg';
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        a.remove();
      }).catch(function (err) { if (err.name !== 'AbortError') handleError(err); });
    }

    // Adds the exact product/variant the ready job was created for through
    // Shopify's own locale-aware Ajax cart endpoint (S04) — a separate
    // commerce boundary from the nirahh-tryon proxy, never carrying any
    // photo, capability or signed URL in its body. A sold-out/inventory
    // rejection (422) is routed to the product page, which already has
    // real-time stock UI, rather than inventing stock wording in the
    // dialog; any other failure shows the generic safe notice and lets the
    // shopper retry without leaving the dialog.
    function cartAddUrl() {
      var root = (config.cartRoot || '/').replace(/\/+$/, '');
      return root + '/cart/add.js';
    }

    function onAddToBagClick() {
      var variantId = numericIdFromGid(readyJob && readyJob.variant_gid);
      if (!variantId) { showNotice('Something went wrong. Please try again.', 'assertive'); return; }
      if (els.addToBag) els.addToBag.disabled = true;
      var controller = newAbortController();
      fetch(cartAddUrl(), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ id: variantId, quantity: 1 }),
        signal: controller.signal
      }).then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (payload) {
          return { ok: response.ok, status: response.status, payload: payload };
        });
      }).then(function (result) {
        if (result.ok) {
          window.location.assign(config.cartUrl || '/cart');
          return;
        }
        if (els.addToBag) els.addToBag.disabled = false;
        if (result.status === 422) {
          window.location.assign((product && product.url) || config.cartUrl || '/');
          return;
        }
        showNotice('Something went wrong. Please try again.', 'assertive');
      }).catch(function (err) {
        if (els.addToBag) els.addToBag.disabled = false;
        if (err.name === 'AbortError') return;
        showNotice('Something went wrong. Please try again.', 'assertive');
      });
    }

    // Session-wide deletion is the only deletion operation the contract
    // exposes; there is no per-photo or per-job delete. It optimistically
    // clears the local view once the immediate revoke responds, rather than
    // blocking on /deletions/status completing (3.6).
    function onDeleteClick() {
      var controller = newAbortController();
      if (els.deleteBtn) els.deleteBtn.disabled = true;
      api.sessionDelete({ session_token: session.token }, controller.signal).then(function () {
        clearAllImages();
        store.remove(KEYS.token);
        store.remove(KEYS.id);
        session.token = null;
        session.id = null;
        session.limits = null;
        session.jobs = [];
        session.photos = [];
        currentJobId = null;
        pendingJobs = {};
        jobPollToken++;
        hideNotice();
        showPanel('expired');
      }).catch(function (err) {
        if (els.deleteBtn) els.deleteBtn.disabled = false;
        if (err.name === 'AbortError') return;
        handleError(err);
      });
    }

    // ---- entry point -------------------------------------------------
    function eligibilityMessage(reason) {
      if (reason === 'missing_references') return "This saree isn't set up for try-on yet.";
      if (reason === 'not_in_rollout') return "This saree isn't in the try-on preview yet.";
      if (reason === 'disabled') return "Try-on isn't available right now.";
      return "This saree isn't available for try-on.";
    }

    function openForProduct(p) {
      var node = bindDialog();
      if (!node) return;
      product = p || {};
      renderSaree(product);

      if (!product.productGid || !product.variantGid) {
        node._nirahhSetOpen(true);
        showPanel(null);
        if (els.sareeTitle && !product.title) els.sareeTitle.textContent = 'Choose a saree';
        showNotice('Open a saree and choose See yourself in it. The homepage button does not pick one for you.', 'polite');
        return;
      }

      if (!enabled) { node._nirahhSetOpen(true); return; }

      photoMode = 'new';
      reusablePhotoId = null;
      currentJobId = null;
      readyJob = null;
      retryJob = null;
      if (els.addToBag) els.addToBag.disabled = true;
      resetPhotoPanel();
      updatePhotoModeView();
      hideNotice();
      node._nirahhSetOpen(true);

      if (!config.signedIn) { showPanel('signin'); return; }

      showPanel('photo');
      setPhotoControlsDisabled(true);
      setStage('Preparing your session\u2026');

      var controller = newAbortController();
      ensureSession(controller.signal)
        .then(function () {
          api.sessionActivity({ session_token: session.token, action: 'select_product' }, controller.signal).catch(function () {});
          // session/resume lists photos oldest first, so the last one is
          // the photo the shopper chose most recently.
          if (session.photos.length) {
            reusablePhotoId = session.photos[session.photos.length - 1].photo_id;
            photoMode = 'reuse';
          }
          var resumableJob = latestProductJob(session.jobs, p, true);
          if (!resumableJob) {
            var last = latestProductJob(session.jobs, p, false);
            if (last && last.status === 'quality_rejected') resumableJob = last;
          }
          return checkEligibility(controller.signal).then(function (eligibility) {
            return { eligibility: eligibility, job: resumableJob };
          });
        })
        .then(function (found) {
          clearStage();
          if (found.eligibility && found.eligibility.eligible === false) {
            // The button is still on the page until catalogue approval and
            // rollout catch up. Closing with no message looked like a
            // failed click. Keep the dialog open and say why generation
            // is not offered.
            showPanel(null);
            showNotice(eligibilityMessage(found.eligibility.reason), 'polite');
            return;
          }
          if (found.job) {
            var token = beginJobPollSequence();
            trackJobDeadline(found.job);
            currentJobId = found.job.job_id;
            // JobSummary carries only a JobState (queued/processing/checking/
            // ready), not the finer JobStatusData.stage text; show a generic
            // placeholder until the authoritative jobStatus call below
            // replaces it (and may switch straight to the Ready panel).
            showPanel('create');
            setCreateStage('checking');
            var c2 = newAbortController();
            api.jobStatus({ session_token: session.token, job_id: found.job.job_id }, c2.signal)
              .then(function (data) { handleJobStatus(data, token); })
              .catch(function (err) {
                if (err.name === 'AbortError' || token !== jobPollToken) return;
                if (!retryJobPoll(token, err)) stopJobPoll(err);
              });
            return;
          }
          updatePhotoModeView();
          setPhotoControlsDisabled(false);
          applyLimits(session.limits);
        })
        .catch(function (err) {
          if (err.name === 'AbortError') return;
          handleError(err);
        });
    }

    return { openForProduct: openForProduct, ensureBound: bindDialog };
  })();

  function init(scope) {
    // Bind the dialog (and so run restorePendingIfSignedIn) on every page
    // load, not just on a click, since a shopper returning from the Shopify
    // sign-in redirect never clicks anything on this load; they just arrive.
    // Binding alone makes no network call — only an actual pending marker
    // from before that redirect triggers openForProduct.
    TryOn.ensureBound();
    initButtons(scope);
  }

  init(document);

  // The theme editor can reload one section's markup without a full page
  // reload. Only the reloaded section's own buttons need (re-)binding; the
  // dialog lives in the layout and is never part of that swap.
  document.addEventListener('shopify:section:load', function (e) {
    initButtons(e.target);
  });
})();
