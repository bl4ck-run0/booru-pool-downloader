# Booru Pool Downloader

A userscript that bulk-downloads pools from boorus. Open any pool page and a small panel appears in the corner. One click later you get a single ZIP, with every file numbered in pool order so comics and image series stay in sequence.

Works on Danbooru, Safebooru, Konachan, yande.re, behoimi.org, lolibooru.moe, e621, e926 and Derpibooru galleries and tags. On Derpibooru, tag and search pages (`/tags/...`, `/search?q=...`) work too; files are numbered in the site's default order, newest first.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. In the userscript manager (Tampermonkey or Violentmonkey), create a new script and paste in `booru-pool-downloader.user.js`.
3. Open a pool page. The panel is there.

## Use

Type your booru username and API key if the pool needs an account to see. Then hit **Download pool**. The pool is packed into a ZIP in the background; when packing finishes, the button turns into **Save ZIP**. Click it and the file goes through the userscript manager's download API (reliable on Firefox and Chromium). Files inside the ZIP are named `12345_0001.png`, `12345_0002.png`, ...

If the save produces nothing, the second button underneath saves directly through the browser instead. The two-step save is deliberate: browsers refuse programmatic downloads without a fresh click.

The panel collapses so it stops covering the page.

## Things worth knowing

- The ZIP is built in browser memory. Fine for most pools; for huge ones let the tab sit while it works.
- Deleted or restricted posts are skipped and counted as failed. Everything else downloads.
- API keys are stored locally in the userscript manager, never sent anywhere but the booru you are on.
- On e621 the script sends a plain User-Agent header as its API rules require.

## Limitations

Only pool pages are supported, not tag searches. Rate limits are respected (downloads run one at a time with a small delay), so very large pools take as long as the site allows.
