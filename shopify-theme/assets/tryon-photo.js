(function () {
  'use strict';

  // Only photos that require conversion go through canvas. The ordinary path
  // preserves the source bytes, including the orientation tag for the server.
  var MiB = 1024 * 1024;
  var supported = ['image/jpeg', 'image/png', 'image/webp'];
  var MAX_DEVICE_PIXELS = 64000000;
  var DECODE_TIMEOUT_MS = 90000;
  function codeError(code) { return Object.assign(new Error(code), { code: code }); }
  function fail(code) { throw codeError(code); }

  function detectedType(header, bytes, file) {
    if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
    if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
    if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') return 'image/webp';
    if (header.slice(4, 8) !== 'ftyp') return '';
    // A still HEIF container can carry its HEVC brand as a compatible brand.
    var length = new DataView(bytes.buffer).getUint32(0);
    if (length < 16 || length > header.length) return '';
    var brands = [header.slice(8, 12)];
    for (var i = 16; i + 4 <= length; i += 4) brands.push(header.slice(i, i + 4));
    if (brands.some(function (b) { return ['msf1', 'hevc', 'hevx', 'hevm', 'hevs', 'avis'].includes(b); })) fail('PHOTO_STILL_REQUIRED');
    if (brands.some(function (b) { return ['heic', 'heix', 'heim', 'heis'].includes(b); })) return 'image/heic';
    if (brands.includes('avif')) return 'image/avif';
    if (brands.includes('mif1') &&
        (/^image\/hei[cf]$/.test(file.type) || /\.hei[cf]$/i.test(file.name))) return 'image/heif';
    return '';
  }

  async function checkStillPNG(file) {
    // Animated PNG declares acTL before its first IDAT. Skip large metadata
    // chunks by offset without reading their contents into memory.
    var offset = 8;
    for (var i = 0; i < 256 && offset + 8 <= file.size; i++) {
      var buffer = await file.slice(offset, offset + 8).arrayBuffer();
      var name = String.fromCharCode.apply(null, new Uint8Array(buffer, 4, 4));
      if (name === 'IDAT') return;
      if (name === 'acTL') fail('PHOTO_STILL_REQUIRED');
      offset += new DataView(buffer).getUint32(0) + 12;
    }
    fail('PHOTO_UNSUPPORTED');
  }

  // Runs inside the decoder worker, so it may use only its own arguments
  // and the libheif global. libheif applies the HEIF rotation and mirror
  // boxes, so the pixels come back upright.
  function heifWorkerMain() {
    self.onmessage = function (event) {
      var images = [];
      function release() { images.forEach(function (image) { try { image.free(); } catch (e) { /* already freed */ } }); }
      function reply(message, transfer) { self.postMessage(message, transfer || []); }
      try {
        var lib = self.libheif();
        images = new lib.HeifDecoder().decode(new Uint8Array(event.data.bytes));
        var image = images.filter(function (candidate) { return candidate.is_primary(); })[0] || images[0];
        var width = image ? image.get_width() : 0;
        var height = image ? image.get_height() : 0;
        if (!(width > 0 && height > 0)) { release(); reply({ code: 'PHOTO_EXPORT_JPEG' }); return; }
        if (width * height > event.data.maxPixels) { release(); reply({ code: 'PHOTO_DEVICE_LIMIT' }); return; }
        var target = { data: new Uint8ClampedArray(width * height * 4), width: width, height: height };
        image.display(target, function (result) {
          release();
          if (!result) { reply({ code: 'PHOTO_EXPORT_JPEG' }); return; }
          reply({ width: width, height: height, pixels: target.data.buffer }, [target.data.buffer]);
        });
      } catch (err) {
        release();
        reply({ code: 'PHOTO_EXPORT_JPEG' });
      }
    };
  }

  // Safari opens HEIC itself; other browsers decode it with libheif. Its
  // WebAssembly compiles synchronously, which Chrome allows only off the
  // main thread, so decoding runs in a worker. Theme assets are served from
  // the CDN, another origin, so the worker starts from a Blob and imports
  // the decoder by absolute URL (asset_url is scheme-relative).
  function decodeHeif(file, decoderUrl, signal) {
    if (!decoderUrl || typeof Worker !== 'function') return Promise.reject(codeError('PHOTO_EXPORT_JPEG'));
    if (signal && signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    var script = 'importScripts(' + JSON.stringify(new URL(decoderUrl, location.href).href) + ');\n(' + heifWorkerMain.toString() + ')();';
    var blobUrl = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
    return new Promise(function (resolve, reject) {
      var worker = null, timer = null, settled = false;
      function settle(done, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (worker) worker.terminate();
        URL.revokeObjectURL(blobUrl);
        done(value);
      }
      function onAbort() { settle(reject, new DOMException('Aborted', 'AbortError')); }
      try {
        worker = new Worker(blobUrl);
      } catch (err) {
        settle(reject, codeError('PHOTO_DECODER_UNAVAILABLE'));
        return;
      }
      // An uncaught error in the worker means the decoder script did not load.
      worker.onerror = function (event) { event.preventDefault(); settle(reject, codeError('PHOTO_DECODER_UNAVAILABLE')); };
      worker.onmessage = function (event) {
        var data = event.data || {};
        if (data.code) settle(reject, codeError(data.code));
        else settle(resolve, data);
      };
      timer = setTimeout(function () { settle(reject, codeError('PHOTO_EXPORT_JPEG')); }, DECODE_TIMEOUT_MS);
      if (signal) signal.addEventListener('abort', onAbort);
      file.arrayBuffer().then(function (bytes) {
        if (!settled) worker.postMessage({ bytes: bytes, maxPixels: MAX_DEVICE_PIXELS }, [bytes]);
      }, function () { settle(reject, codeError('PHOTO_DEVICE_LIMIT')); });
    });
  }

  function scaleFor(width, height, pixelLimit) {
    return Math.min(1, 8192 / Math.max(width, height), Math.sqrt(pixelLimit / (width * height)));
  }

  // Draw the source at the largest scale that fits the backend's pixel and
  // byte limits and return it as a JPEG.
  async function encodeJPEG(source, width, height, scale, target, signal) {
    var canvas = document.createElement('canvas');
    try {
      for (var pass = 0; pass < 5; pass++) {
        if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
        canvas.width = Math.max(1, Math.floor(width * scale));
        canvas.height = Math.max(1, Math.floor(height * scale));
        var ctx = canvas.getContext('2d');
        if (!ctx) { scale *= 0.7; continue; }
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
        var encoded = await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/jpeg', 0.95); });
        if (encoded && encoded.type === 'image/jpeg' && encoded.size > 0 && encoded.size <= target) {
          return new File([encoded], 'try-on-photo.jpg', { type: 'image/jpeg' });
        }
        // Some mobile canvases have a smaller area limit than the backend.
        // Draw again from the original after either that limit or the byte cap.
        scale *= encoded && encoded.size > target ? Math.sqrt(target / encoded.size) * 0.96 : 0.7;
      }
      fail('PHOTO_DEVICE_LIMIT');
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  // options.heicDecoderUrl is the theme asset URL of the libheif decoder.
  async function prepare(file, limits, signal, options) {
    limits = limits || {};
    var byteLimit = limits.max_upload_bytes || 10 * MiB;
    var pixelLimit = limits.max_image_pixels || 40000000;
    if (file.size > 64 * MiB) fail('PHOTO_DEVICE_LIMIT');
    var bytes = new Uint8Array(await file.slice(0, 512).arrayBuffer());
    var header = String.fromCharCode.apply(null, bytes);
    var kind = detectedType(header, bytes, file);
    var direct = supported.includes(kind);
    if (!kind) fail('PHOTO_UNSUPPORTED');
    var named = file.type === kind ? file : new File([file], file.name, { type: kind });
    var image = new Image();
    var url = URL.createObjectURL(named);
    var decoded = null;
    try {
      // Let the browser read the image dimensions and apply its native
      // orientation. Rasterization is only required for the canvas path.
      var loaded = await new Promise(function (resolve) {
        image.onload = function () { resolve(true); };
        image.onerror = function () { resolve(false); };
        image.src = url;
      });
      var source = image, width, height;
      if (loaded) {
        width = image.naturalWidth;
        height = image.naturalHeight;
        if (direct && scaleFor(width, height, pixelLimit) === 1 && named.size <= byteLimit) return named;
        if (width * height > MAX_DEVICE_PIXELS) fail('PHOTO_DEVICE_LIMIT');
        if (kind === 'image/png') await checkStillPNG(file);
        if (kind === 'image/webp' && header.slice(12, 16) === 'VP8X' && (bytes[20] & 2)) fail('PHOTO_STILL_REQUIRED');
      } else if (direct) {
        if (named.size <= byteLimit) return named; // backend validates the original
        fail('PHOTO_DEVICE_LIMIT');
      } else if (kind === 'image/heic' || kind === 'image/heif') {
        var pixels = await decodeHeif(file, options && options.heicDecoderUrl, signal);
        width = pixels.width;
        height = pixels.height;
        decoded = document.createElement('canvas');
        decoded.width = width;
        decoded.height = height;
        var decodedCtx = decoded.getContext('2d');
        if (!decodedCtx) fail('PHOTO_DEVICE_LIMIT');
        decodedCtx.putImageData(new ImageData(new Uint8ClampedArray(pixels.pixels), width, height), 0, 0);
        source = decoded;
      } else {
        fail('PHOTO_EXPORT_JPEG');
      }
      return await encodeJPEG(source, width, height, scaleFor(width, height, pixelLimit), Math.min(byteLimit, 7 * MiB - 1), signal);
    } catch (err) {
      if (typeof err.code === 'string' || err.name === 'AbortError') throw err;
      fail('PHOTO_DEVICE_LIMIT');
    } finally {
      if (decoded) { decoded.width = 0; decoded.height = 0; }
      image.removeAttribute('src');
      URL.revokeObjectURL(url);
    }
  }

  window.NirahhTryOnPhoto = { prepare: prepare };
})();
