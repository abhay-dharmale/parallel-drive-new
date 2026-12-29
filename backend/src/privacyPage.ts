/**
 * privacyPage.ts — the page behind the app's Privacy link. Same facts
 * as PrivacyDisclosureModal.tsx in the app; change both together.
 */
const FACTS = [
  'No account, email or phone number is needed. The app signs in anonymously and stores the display name you type.',
  'Everyone in your drive can see your exact live location while the drive is active. Only share the drive code with people you trust.',
  'Your location record is deleted when the drive ends or when you leave. There is no location history.',
  'For your own route, your exact start point is sent to public OpenStreetMap routing servers (OSRM and Valhalla). Another driver\'s position is rounded to about 100 metres before it is sent.',
  'Destination search sends what you type and your rough area (about 1 km) to Photon (komoot) or Nominatim (OpenStreetMap).',
  'Map tiles come from OpenFreeMap/OpenStreetMap, which see the map area you view.',
  'Music searches and playback use Audius, YouTube or Spotify, whichever you pick. If a search service is unavailable, the search text may go to Apple\'s iTunes search. We keep no listening history.',
  'Vibes and quick messages are delivered live and never saved.',
  'Payments happen on Razorpay\'s page. We keep the order, plan, amount and dates, never your card or UPI details.',
  'No ads and no tracking SDKs.',
];

export const PRIVACY_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Privacy - Parallel Drive</title>
<style>
body{font-family:system-ui,sans-serif;background:#070B1A;color:#EEF2FF;max-width:640px;margin:0 auto;padding:32px 20px;line-height:1.6}
li{margin-bottom:12px}
</style>
</head>
<body>
<h1>Privacy</h1>
<ul>
${FACTS.map((fact) => `<li>${fact}</li>`).join('\n')}
</ul>
</body>
</html>`;
