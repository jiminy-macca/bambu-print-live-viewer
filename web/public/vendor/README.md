# Third-party code

## hls.js

- **File:** `hls.js` — the "light" build, version 1.5.20
- **Source:** https://github.com/video-dev/hls.js
- **Obtained from:** https://cdn.jsdelivr.net/npm/hls.js@1.5.20/dist/hls.light.min.js
- **Copyright:** Dailymotion and the hls.js contributors
- **Licence:** Apache License 2.0 — full text in `LICENSE-Apache-2.0.txt`

It is vendored rather than loaded from a CDN because the page's Content-Security-Policy
forbids third-party origins, and because a camera page should not stop working when somebody
else's CDN does.

The minified build carries no licence header of its own — the bundler strips it — so the
attribution above and the licence text beside it are what satisfy Apache-2.0 section 4 when
this repository is redistributed. Keep both with the file.

Everything else in this project is original work under the licence in the repository root.
