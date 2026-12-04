# Third-party notices

## libheif-js 1.23.5 (libheif 1.23 and libde265)

- **File:** `shopify-theme/assets/libheif-1.23.5.js`, an unmodified copy of `libheif-wasm/libheif-bundle.js` from the npm package `libheif-js@1.23.5`.
- **SHA-256:** `074b2b55ef3de477ba9f794ca381f3f0324c1cba8c91b4af07395f39c22d54cc`
- **Purpose:** the try-on dialog loads it only when a browser cannot open a HEIC/HEIF photo itself (Chrome, Edge and Firefox). It converts the photo to JPEG on the shopper's device before upload.
- **Licence:** GNU Lesser General Public License v3.0. The full text, with the GNU GPL v3.0 it incorporates, is in [licenses/libheif-LICENSE.txt](licenses/libheif-LICENSE.txt).
- **Source:**
  - <https://www.npmjs.com/package/libheif-js/v/1.23.5>
  - <https://github.com/catdad-experiments/libheif-js>
  - <https://github.com/strukturag/libheif>
  - <https://github.com/strukturag/libde265>

To replace it, build or download another `libheif-bundle.js`, save it under a new asset name, and update `heicDecoderUrl` in `shopify-theme/snippets/tryon-dialog.liquid`.
