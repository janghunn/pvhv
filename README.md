# Potentially Visible Hidden-Volume Rendering for Multi-View Warping

Effective depth peeling (EDP) with potentially visible hidden volumes (PVHVs), an offline GPU renderer, figures, and an interactive WebGL2 demo.

[Live project page](https://janghunn.github.io/pvhv/)

## Provenance

This repository is an independent clean-room re-implementation written in 2026 from the published paper text. It is not the code used for the paper's experiments, and its figures and numbers are not the paper's results.

Applications of the method, such as depth-of-field rendering, are described in the [paper](https://doi.org/10.1145/3592108) and are not implemented in this re-implementation.

The paper is by Janghun Kim and Sungkil Lee (Sungkyunkwan University, Suwon, South Korea), ACM Transactions on Graphics 42(4), Article 86, 2023: [paper (doi:10.1145/3592108)](https://doi.org/10.1145/3592108), [PDF in the ACM Digital Library](https://dl.acm.org/doi/pdf/10.1145/3592108).

## Layout

| Directory | Contents |
| --- | --- |
| [renderer/](renderer/README.md) | Headless EGL renderer, PVHV/EDP, depth-peeling baselines, warping and verification |
| [models/](models/README.md) | Model sources, licences and verified downloads into the ignored cache |
| [figures/](figures/README.md) | Re-implementation results and their model credits |
| [blender/](blender/README.md) | Cycles source-view render and hidden-layer teaser composition |
| [demo/](demo/README.md) | WebGL2 scene exporter, harness and cross-checks |
| [docs/](docs/index.html) | Published English and Korean pages, fonts, figures and demo assets |
| [kit/](kit/) | Vendored paper-kit, bilingual page content, build and checks |

## Quick start

The renderer requires Python 3.11 and an NVIDIA driver providing EGL with OpenGL 4.3. Create its environment from `renderer/`, as described in the [renderer setup](renderer/README.md):

```sh
cd renderer
conda env create -f environment.yml
conda activate pvhv
cd ..
```

From the repository root, download and verify the textured models (about 5.5 GB including archives). The procedural blocks scene needs no download:

```sh
python3 models/fetch_models.py
python3 models/fetch_models.py --check
```

Verify the sampled novel views and regenerate or check the three renderer figures:

```sh
cd renderer
python -m pvhv info
python -m pvhv verify --scenes blocks,sanmiguel,bistro,chess --views 16
python -m pvhv figures --out ../figures
python -m pvhv figures --check ../figures
cd ..
```

The teaser also requires Blender 5.2.2 and an NVIDIA GPU with OptiX or CUDA. See the [Blender requirements and settings](blender/README.md). From the repository root:

```sh
blender/install_blender.sh
conda activate pvhv && blender/make_teaser.sh
conda activate pvhv && blender/make_teaser.sh --check
```

The page already contains the exported demo data. To regenerate and byte-check it with the renderer environment active, run from the repository root:

```sh
PVHV_MODELS_CACHE="$PWD/models/cache" python demo/export_scene.py --out docs/assets/demo
PVHV_MODELS_CACHE="$PWD/models/cache" python demo/export_scene.py --check
```

## Project page

GitHub Pages publishes `docs/` from `main` at `/pvhv/`. The empty `docs/.nojekyll` disables Jekyll so the tracked Astro bundles under `docs/_astro/` are served. The page content, kit source and checks live in `kit/`, outside the published tree.

Build with Node 22.19 or newer. A clean clone needs npm registry access to install the locked dependencies.

```sh
npm ci --prefix kit --include=dev
node kit/site/build.mjs
```

The build replaces the managed HTML, Astro bundles and fonts. The image and demo trees under `docs/assets/` are maintained by their existing workflows. The site bundles [Geist under the SIL Open Font License](docs/fonts/OFL-Geist.txt) and [S-Core Dream](docs/fonts/LICENSE-S-Core-Dream.txt).

The build replaces or removes a published file only when the file and its index entry match the last commit. If a file it would replace or remove has uncommitted changes, the build refuses and names the file. Output from an earlier build that you have not committed counts as such a change when the new build produces different bytes for that file. Commit that output, or restore those files from the last commit, before you rebuild. Restoring discards every uncommitted change to those files. Files that the earlier build added stay in place as untracked files until you delete them. The build leaves untracked regular files under `docs/_astro/`, `docs/ko/` and `docs/fonts/` in place, and the build check reports them as `Extra:`. If those folders hold a symlink, another entry that is neither a file nor a folder, or a `.git` entry, the build refuses before it changes anything and names the entry. It refuses a `.git` entry directly in `docs/` the same way. The build also refuses and names the folder when it cannot list a folder that holds a file it would publish, or a published file that the last commit holds, because that folder could hide such an entry. It skips any other folder that it cannot list. If the build can list but not enter a folder that holds a file it would publish or remove, it stops with a permission error that names one of those files. The build never deletes a published file. Instead, it moves each file that it replaces or removes into a new `kit/paper-kit/.astro/replaced-*` directory that only your user account can open, and prints that directory. A program that still has an old file open writes to the moved file. These directories hold recovery data, and `git clean -X` deletes them. Delete them by hand when you no longer need them. If a file changes after the build checked it, the build stops and names the file and the path where it kept the file. It also puts the file back at its original path when that path is free. The file at that path and the kept copy are then the same file, so a later write that changes it in place, such as a shell redirect, also changes the kept copy. After every publish, the build reads the published files once more and stops if one of them differs from the new output. It does not report a save made after that read. If a stopped publish leaves a `kit/paper-kit/.astro/publish-*` directory, the next build refuses until you restore or remove that directory by hand, and the `replaced-*` directory with the same suffix holds the files it moved.

Preview the committed publish set with `node kit/site/tools/serve.mjs --port 18409` and open `http://127.0.0.1:18409/pvhv/` or `http://127.0.0.1:18409/pvhv/ko/`.

Run the checks from the repository root. The publish-set check reads the selected commit's blobs. Use `--rev <commit>` to select a commit other than `HEAD`.

```sh
node --test kit/site/tests/*.test.mjs
python3 -B -m unittest discover -s kit/site/tests -p 'test_*.py'
python3 -B kit/site/checks/content_diff.py
python3 -B kit/site/checks/publish_set.py
node kit/site/vendor.mjs check
node kit/site/build.mjs --check
node --test demo/tests/
python3 -B demo/payload_size.py
```

The browser and Lighthouse checks use Chrome or Chromium and loopback servers. Each evidence option takes a new directory outside the published and vendored source trees. Lighthouse reports loopback measurements of the new and published baseline pages in the same run.

```sh
node kit/site/tools/browser_check.mjs --shots /tmp/pvhv-screenshots
node kit/site/tools/lighthouse.mjs --out /tmp/pvhv-lighthouse
```

The vendor check verifies the recorded hashes. The vendored files match Studio commit `a66dd43`, which ports PVHV's takeaway and PostCSS changes onto `0c7c2d3`. Running `node kit/site/vendor.mjs check --studio /path/to/web-style-studio` reports no mismatches.

Run `node kit/site/vendor.mjs update --studio /path/to/web-style-studio --commit <sha>` to import the studio files. Install dependencies with `npm ci --prefix kit --include=dev` and rebuild.

### Language and template differences

- English is at `/pvhv/` and Korean is at `/pvhv/ko/`. With JavaScript enabled, `?lang=ko` and a saved Korean preference redirect the English route to Korean while keeping the query and fragment. `?lang=en` pins English. A direct visit to the Korean route uses Korean even with a saved English preference. Both routes are readable without JavaScript.
- The language control links between routes and saves the choice. Switching routes reloads the demo. Language and theme changes apply in the current tab. A valid legacy `ws-theme` migrates when `paper-kit-theme` is unset.
- A redirect based on the saved Korean preference rechecks the preference when the Korean page loads. If another tab saved English before that check, the page returns to English with the same query and fragment. The Korean page rechecks only on arrival from that redirect.
- The recheck uses session storage and matches the Navigation API entry key when available. The redirect replaces the page and keeps that key. A new history entry gets a new key. Browsers without an entry key match the history length. With that fallback, typing the same Korean URL immediately after cancelling a saved-preference redirect can open English if English is now saved and the tab has reached Chrome's limit of 50 history entries. With browser storage blocked, visitors can still switch routes using the language link and explicit query parameter.
- The kit hero lists the authors and affiliation separately, moves the venue link above the title and places the labelled takeaway below it at `#takeaway`. The label reads Takeaway in English and 요약 in Korean. The theme control displays a text label, and the footer displays the current bundled font notice and licence links. Same-page links on the Korean route resolve under `/pvhv/ko/`. The [content-diff entries](kit/site/checks/content-diff-expected.json) account for these changes.
- The Korean captions and prose remove 11 commas under the Korean writing rule C-11. The affected spans are `레이어이며,` in the teaser alt text, `영역이며,`, `한정하며,` and `유지하고,` in the three method panel alts, `유지하지만,` in the third panel caption, `볼륨이며,` in the first method bullet, `표시하며,` in the keep/cull caption, `아니며,` and `있으며,` in the re-implementation paragraphs, and `줄이고,` and `포착하며,` in the Korean abstract. The hero and Results retain the re-implementation disclosure, so the three figures omit the repeated caption sentence.
- With Jekyll disabled, the former `SLOTS.html` and `assets/demo/ATTRIBUTION.html` routes are retired. The [demo asset credits](docs/assets/demo/ATTRIBUTION.md) ship as Markdown.

### Figures and demo

| Figure | Published media | Aspect |
| --- | --- | --- |
| Teaser | `assets/img/teaser.webp` | 16:9 |
| Method panels | `assets/img/method-pvhv-definition.svg`, `assets/img/method-pvhv-edges.svg`, `assets/img/method-edp-culling.svg` | 9:8 each |
| Keep/cull results | `assets/img/results-keep-cull.webp` | 1950:625 |
| Warping comparison | `assets/img/results-comparison.webp` | 1950:625 |

The method diagrams redraw Figs. 2 and 3(a) and Sec. 4.1/Fig. 7 of the paper. The panels have English lettering and bilingual captions and alt text. Light mode and print show the original diagram colours on white backgrounds. Dark mode filters the panels on screen to invert lightness while keeping the hues. The teaser shows the San Miguel courtyard and both results figures compare San Miguel with Bistro. The page gathers both model credits in `#credits` after Results and links to that section from the footer.

The page loads `assets/js/demo.js` as the demo nears the viewport. The script replaces the direct `.slot-box` child of `#demo-root` with the WebGL2 demo or a localized fallback. The demo includes a CC0 chess set and a procedural blocks scene, with attribution and the re-implementation label. Drag the demo view or Tab to the canvas and use the arrow keys. WebGL2, floating-point render targets and four draw buffers are required. See [demo controls and checks](demo/README.md).

## Model licences and attribution

| Model | Licence | Attribution |
| --- | --- | --- |
| San Miguel 2.0, low-polygon real-time version | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/); see bundled-licence note below | San Miguel 2.0 © Guillermo M. Leal Llaguno (Evolución Visual); 2017 version by Morgan McGuire, Guedis Cardenas, Michael Mara and Nicholas Hull; from Morgan McGuire's Computer Graphics Archive (https://casual-effects.com/data); licensed CC BY 3.0 (https://creativecommons.org/licenses/by/3.0/) |
| Amazon Lumberyard Bistro, exterior | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Amazon Lumberyard Bistro © 2017 Amazon Lumberyard; released in the NVIDIA ORCA collection (https://developer.nvidia.com/orca/amazon-lumberyard-bistro); via Morgan McGuire's Computer Graphics Archive; licensed CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/) |
| Chess Set by Riley Queen, Poly Haven (1k glTF) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | Chess Set by Riley Queen, Poly Haven (https://polyhaven.com/a/chess_set), CC0 1.0 (https://creativecommons.org/publicdomain/zero/1.0/) |

The McGuire archive lists CC BY 3.0 for San Miguel, while the `license.txt` bundled in `San_Miguel.zip` (labelled “San Miguel 2.1”) states: “This model is free for research and educational use with attribution.” These renders are for non-commercial research and educational purposes and carry that attribution. See [model licence notes](models/README.md).

The full model downloads remain in the ignored cache. The demo redistributes re-exported CC0 chess geometry and three unchanged diffuse JPEGs, with [asset credits](docs/assets/demo/ATTRIBUTION.md). The blocks scene is procedural code under this repository's MIT licence.

## Known limitations

1. In `renderer/pvhv/cli.py`, two `render` runs started at the same moment into the same empty `--out` directory can race. This is an accepted limitation; the outputs are regenerable.
2. The chess glTF batch order in `renderer/pvhv/scene.py` depends on `PYTHONHASHSEED`. Set `PYTHONHASHSEED=0` for reproducible renderer ordering. The demo exporter sorts its batches itself.
3. `CYCLES_DEVICE_INDEX` and `PVHV_EGL_DEVICE` may map to different physical GPUs. This affects speed only; see the [GPU mapping notes](blender/README.md).
4. The re-implementation's EDP is not equivalent to full depth peeling. The [renderer verification gates](renderer/README.md) measure losses on sampled views: pixels a BDP warp gets right and an EDP warp does not. Those measured losses are not a general error bound or the paper's results.

## Citation

```bibtex
@article{kim2023pvhv,
author = {Kim, Janghun and Lee, Sungkil},
title = {Potentially Visible Hidden-Volume Rendering for Multi-View Warping},
year = {2023},
issue_date = {August 2023},
publisher = {Association for Computing Machinery},
address = {New York, NY, USA},
volume = {42},
number = {4},
issn = {0730-0301},
url = {https://doi.org/10.1145/3592108},
doi = {10.1145/3592108},
abstract = {This paper presents the model and rendering algorithm of Potentially Visible Hidden Volumes (PVHVs) for multi-view image warping. PVHVs are 3D volumes that are occluded at a known source view, but potentially visible at novel views. Given a bound of novel views, we define PVHVs using the edges of foreground fragments from the known view and the bound of novel views. PVHVs can be used to batch-test the visibilities of source fragments without iterating individual novel views in multi-fragment rendering, and thereby, cull redundant fragments prior to warping. We realize the model of PVHVs in Depth Peeling (DP). Our Effective Depth Peeling (EDP) can reduce the number of completely hidden fragments, capture important fragments early, and reduce warping cost. We demonstrate the benefit of our PVHVs and EDP in terms of memory, quality, and performance in multi-view warping.},
journal = {ACM Trans. Graph.},
month = jul,
articleno = {86},
numpages = {11},
keywords = {potentially visible hidden volume, visibility, multi-fragment rendering, depth peeling, view warping}
}
```

## Licence

MIT, © 2026 Janghun Kim; see [LICENSE](LICENSE). Models retain their own licences as listed above.
