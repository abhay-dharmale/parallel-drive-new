/**
 * appLinks.ts — the app's public links, one place to change them.
 *
 * The presentation website is not public yet, so WEBSITE_URL
 * points at the GitHub repo for now and the About row is
 * labelled "Website / GitHub". When the site goes public, change
 * WEBSITE_URL here (and the label in AboutModal) — nothing else
 * hard-codes these URLs.
 */
export const GITHUB_URL =
  'https://github.com/abhay-dharmale/parallel-drive-new';

/** Placeholder until the public website exists: the GitHub repo. */
export const WEBSITE_URL = GITHUB_URL;

// /privacy is served by the backend. /terms does not exist yet:
// publish it before the Play listing goes live.
export const PRIVACY_URL = 'https://parallel-drive-new.vercel.app/privacy';
export const TERMS_URL = 'https://parallel-drive-new.vercel.app/terms';
