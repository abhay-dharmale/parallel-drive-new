const test = require('node:test');
const assert = require('node:assert/strict');

// Import the mathematical pointToPolyline formula matching routingService.ts
function distanceToRoutePolylineMeters(point, polyline) {
  if (!polyline || polyline.length === 0) return Infinity;
  if (polyline.length === 1) {
    const [pLng, pLat] = point;
    const [rLng, rLat] = polyline[0];
    const R = 6371000;
    const rad = Math.PI / 180;
    const dLat = (rLat - pLat) * rad;
    const dLng = (rLng - pLng) * rad * Math.cos(((pLat + rLat) / 2) * rad);
    return Math.sqrt(dLat * dLat + dLng * dLng) * R;
  }

  const [pLng, pLat] = point;
  const R = 6371000;
  const rad = Math.PI / 180;
  let minDistance = Infinity;

  for (let i = 0; i < polyline.length - 1; i++) {
    const [aLng, aLat] = polyline[i];
    const [bLng, bLat] = polyline[i + 1];

    const midLat = ((aLat + bLat) / 2) * rad;
    const cosLat = Math.cos(midLat);

    const abX = (bLng - aLng) * rad * R * cosLat;
    const abY = (bLat - aLat) * rad * R;

    const apX = (pLng - aLng) * rad * R * cosLat;
    const apY = (pLat - aLat) * rad * R;

    const abLenSq = abX * abX + abY * abY;
    let t = 0;
    if (abLenSq > 0) {
      t = (apX * abX + apY * abY) / abLenSq;
      t = Math.max(0, Math.min(1, t));
    }

    const nearestX = t * abX;
    const nearestY = t * abY;

    const distX = apX - nearestX;
    const distY = apY - nearestY;
    const dist = Math.sqrt(distX * distX + distY * distY);

    if (dist < minDistance) {
      minDistance = dist;
    }
  }

  return minDistance;
}

test('Navigation Cross-Track & Off-Route Engine', async (t) => {
  // Road route from Pune Station to Lonavala along NH48 (sample segment)
  const routePolyline = [
    [73.8567, 18.5204], // Pune station
    [73.8400, 18.5300], // Shivaji Nagar
    [73.8100, 18.5700], // Khadki
    [73.7900, 18.6000], // Dapodi
    [73.7500, 18.6500], // Pimpri
  ];

  await t.test('1. User exactly on route polyline returns ~0m', () => {
    const userLoc = [73.8400, 18.5300];
    const dist = distanceToRoutePolylineMeters(userLoc, routePolyline);
    assert.ok(dist < 1.0, `Distance should be < 1m, got: ${dist}m`);
  });

  await t.test('2. User driving parallel on road (15m offset) is within 50m threshold', () => {
    // 0.00015 deg lat ~ 16.6m north
    const userLoc = [73.8400, 18.53015];
    const dist = distanceToRoutePolylineMeters(userLoc, routePolyline);
    assert.ok(dist > 5 && dist < 30, `Distance should be ~10-20m, got: ${dist}m`);
    assert.ok(dist <= 50, 'Must not be considered off-route');
  });

  await t.test('3. User near junction (25m from segment) is within 50m threshold', () => {
    const userLoc = [73.8102, 18.5701];
    const dist = distanceToRoutePolylineMeters(userLoc, routePolyline);
    assert.ok(dist <= 50, `Distance should be <= 50m, got: ${dist}m`);
  });

  await t.test('4. User taking a wrong turn (> 80m from road) exceeds 50m threshold', () => {
    // Offset by 0.001 deg lat ~ 111m
    const userLoc = [73.8400, 18.5310];
    const dist = distanceToRoutePolylineMeters(userLoc, routePolyline);
    assert.ok(dist > 50, `Distance should exceed 50m threshold, got: ${dist}m`);
  });

  await t.test('5. Off-route counter requires 3 consecutive reliable samples before reroute', () => {
    let offRouteCount = 0;
    let rerouteTriggered = false;
    const OFF_ROUTE_THRESHOLD = 50;

    function processLocationSample(loc, accuracy) {
      const dist = distanceToRoutePolylineMeters([loc.lng, loc.lat], routePolyline);
      const isReliable = accuracy <= 40;

      if (isReliable && dist > OFF_ROUTE_THRESHOLD) {
        offRouteCount += 1;
        if (offRouteCount >= 3) {
          rerouteTriggered = true;
          offRouteCount = 0;
        }
      } else if (isReliable && dist <= OFF_ROUTE_THRESHOLD) {
        offRouteCount = 0;
      }
    }

    // Sample 1: Off route (80m)
    processLocationSample({ lng: 73.8400, lat: 18.5310 }, 10);
    assert.equal(offRouteCount, 1);
    assert.equal(rerouteTriggered, false);

    // Sample 2: Degraded GPS spike (accuracy = 65m > 40m) -> IGNORED
    processLocationSample({ lng: 73.8400, lat: 18.5330 }, 65);
    assert.equal(offRouteCount, 1, 'Degraded GPS sample must be ignored');
    assert.equal(rerouteTriggered, false);

    // Sample 3: Single return to route (10m) -> RESETS counter
    processLocationSample({ lng: 73.8400, lat: 18.5301 }, 10);
    assert.equal(offRouteCount, 0, 'Return to route resets offRouteCount');

    // Genuine 3 consecutive off-route samples:
    processLocationSample({ lng: 73.8400, lat: 18.5310 }, 10); // 1
    assert.equal(offRouteCount, 1);
    processLocationSample({ lng: 73.8400, lat: 18.5312 }, 12); // 2
    assert.equal(offRouteCount, 2);
    processLocationSample({ lng: 73.8400, lat: 18.5315 }, 11); // 3 -> Triggers!
    assert.equal(rerouteTriggered, true, '3 consecutive off-route samples must trigger reroute');
    assert.equal(offRouteCount, 0, 'Counter resets after triggering reroute');
  });

  await t.test('6. Stale reroute response arriving after generation bump is ignored', () => {
    let activeGeneration = 1;
    let currentRouteId = 'route-v1';

    function onRerouteResponseReceived(responseGen, newRouteId) {
      if (responseGen !== activeGeneration) {
        return; // Stale, drop!
      }
      currentRouteId = newRouteId;
    }

    // Simulate user changes destination or triggers new reroute
    const staleRequestGen = activeGeneration;
    activeGeneration = 2; // Generation bumped to 2

    // Late response arrives from generation 1:
    onRerouteResponseReceived(staleRequestGen, 'stale-route');
    assert.equal(currentRouteId, 'route-v1', 'Stale reroute response must be dropped');

    // Fresh response arrives from generation 2:
    onRerouteResponseReceived(2, 'fresh-route-v2');
    assert.equal(currentRouteId, 'fresh-route-v2', 'Current generation response accepted');
  });
});
