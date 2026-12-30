# Parallel Drive website

Static presentation site for Parallel Drive. One self-contained `index.html`
(no build step, no environment variables, no secrets). The only external
requests are Google Fonts; download links point to GitHub Releases and the
privacy link points to the backend privacy page.

## Deploy on Vercel (free Hobby plan)

1. Merge the branch carrying this folder into `main` first.
2. In Vercel, **Add New → Project** and import the
   `abhay-dharmale/parallel-drive-new` GitHub repo as a **new, separate
   project** (do not reuse the backend project — that one serves the API).
3. Set **Root Directory** to `website`.
4. Framework Preset: **Other**. Leave Build Command and Output Directory
   empty — Vercel serves the static files as-is.
5. No environment variables are needed. Click **Deploy**.
6. Vercel gives a free `*.vercel.app` URL. That URL is the public website
   link to put in the app's About section.

Notes:

- Hobby plan is free and does not auto-bill; there is no card on file.
- Every later push to `main` that touches `website/` redeploys the site
  automatically. Pushes that don't touch it may still trigger a deploy of
  the same static files — harmless.
- To update the download button when a new APK ships, edit the
  `releases/tag/v1.0.36` links in `index.html` to the new tag.
- A custom domain can be attached later in the Vercel project settings;
  the domain itself would be a paid purchase, so only with explicit approval.
