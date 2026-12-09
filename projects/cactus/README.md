# cactus

All three Cactus models in one engine. [Mirage](https://huggingface.co/Cactus-Compute/mirage) reads a photo, [Whistle](https://huggingface.co/Cactus-Compute/whistle) hears a spoken request (or type it), and [Needle 3](https://huggingface.co/Cactus-Compute/needle3) picks one of seven tools (outline, count, blur, crop, read text, describe, undo). Page code matches the named thing to Mirage's objects and draws on the photo. Everything runs in the browser through WebAssembly; nothing is uploaded.

**Live:** [cactus.apps.andymolenda.com](https://cactus.apps.andymolenda.com)

## Files

| File | What it is |
|------|------------|
| `index.html` | The page |
| `worker.js` | Engine worker: loads the runtime and weights, runs model calls. Identical in needle, whistle and cactus; change all three together |
| `vendor/cactus.js`, `vendor/cactus.wasm` | Cactus runtime 4.2.2, WebAssembly build, unmodified |
| `vendor/LICENSE.txt` | Apache-2.0 license for the runtime |

Weights are fetched from Hugging Face at a pinned commit on first use, checked against a SHA-256 in `worker.js`, and kept in Cache Storage.

## Updating

- **Engine:** copy `cactus.js` and `cactus.wasm` from `releases/<version>/wasm/` in [Cactus-Compute/cactus](https://huggingface.co/Cactus-Compute/cactus) and check them against that release's `manifest.json`. 4.2.2: `cactus.js` `5c86183d…7f0912`, `cactus.wasm` `97e7cd98…554b39`.
- **Weights:** change `url`, `size` and `sha256` in the `MODELS` table of `worker.js` together.

## Run locally

```
python3 -m http.server 8000
```

## Credits

The engine and weights are by [Cactus Compute](https://github.com/cactus-compute/cactus), Apache-2.0. The page is written from scratch.
