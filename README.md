# Cadux

The promotional and download site for **Cadux** — a private, open-source messenger concept.

[**View the live site →**](https://cadenceaofficial.github.io/cadux/)

![Cadux social preview](assets/og.png)

## What this is

A fast, dependency-free marketing site built with hand-written HTML, CSS, and JavaScript. It includes:

- An editorial dark/light design with a remembered theme
- An animated phone mockup and an interactive desktop chat preview
- Feature, security, download, FAQ, and open-source sections
- OS-aware “For you” download cards
- Local-only chat demo (messages never leave the page)
- Self-hosted fonts, SVG icon sprite, favicon, web manifest, and social card
- Responsive layouts, reduced-motion support, and a branded 404 page
- A GitHub Actions workflow that deploys the site to GitHub Pages

> **Important:** this repository contains the **website**, not the Cadux messenger client.
> The app features, platform builds, audits, and release links are marketing placeholders.
> None of the downloadable app binaries exist yet. Update the links and copy before
> presenting the downloads as real.

## Run it locally

No build step, package manager, or framework is required. From this directory:

```sh
python3 -m http.server 4173
```

Then open <http://localhost:4173>. Any static file server works.

To preview the branded 404 with its `/cadux/` base path, serve a directory that contains
this repository at `/cadux/`, for example:

```sh
mkdir -p /tmp/cadux-preview
ln -sfn "$PWD" /tmp/cadux-preview/cadux
cd /tmp/cadux-preview && python3 -m http.server 4174
```

Then visit <http://localhost:4174/cadux/404.html>.

## Customize

| What | Where |
| --- | --- |
| Headlines, copy, FAQ answers | `index.html` |
| Colors, spacing, typography | `css/style.css` (`:root` at the top) |
| Theme, navigation, chat demo, OS detection | `js/main.js` |
| Download destinations | `href` values on `.download-card` in `index.html` |
| Social preview image | `assets/og.png` (1200 × 630) |
| App icons | `assets/icon-192.png`, `assets/icon-512.png`, the maskable variants, `assets/apple-touch-icon.png` |
| Canonical/OG URLs | `<head>` of `index.html` |
| GitHub Pages path | `base` in `404.html`, `start_url`/`scope` in `site.webmanifest` |
| Deployment | `.github/workflows/pages.yml` |

If you rename the repository or connect a custom domain, update the absolute URLs as well
(`canonical`, `og:url`, `og:image`, `twitter:image`, `sitemap.xml`, and `robots.txt`).

### Replacing the download links

All five platform cards currently point to the GitHub Releases page. Once real builds exist,
change each card to its direct asset URL, for example:

```html
<a class="download-card" data-os="windows"
   href="https://github.com/CadenceaOfficial/cadux/releases/download/v1.0.0/Cadux-1.0.0-win-x64.exe">
```

The JavaScript automatically adds the “For you” badge to the card matching the visitor's OS.

## Deploy to GitHub Pages

A workflow is included. In the repository, open **Settings → Pages** and set **Source** to
**GitHub Actions**. Every push to `main` will publish the site.

The workflow copies only the public site files into the Pages artifact, so the README,
license, and repository metadata are not served.

## Structure

```text
.
├── index.html
├── 404.html
├── css/style.css
├── js/head.js          # applies the saved theme before first paint
├── js/main.js          # navigation, reveal, downloads, chat demo
├── assets/
│   ├── fonts/          # Inter + Instrument Serif (SIL OFL)
│   ├── icons.svg       # SVG sprite
│   ├── favicon.svg
│   ├── icon-192.png
│   ├── icon-512.png
│   ├── icon-maskable-192.png
│   ├── icon-maskable-512.png
│   ├── apple-touch-icon.png
│   └── og.png
├── site.webmanifest
├── robots.txt
├── sitemap.xml
├── LICENSE
└── SECURITY.md
```

## License

The website code is released under the [MIT License](LICENSE).
Inter and Instrument Serif are licensed under the SIL Open Font License; see
[`assets/fonts/OFL.txt`](assets/fonts/OFL.txt).

Cadux is a concept brand. The copy on the site describes an intended product and should
not be read as an audit or a guarantee of a shipping application.
