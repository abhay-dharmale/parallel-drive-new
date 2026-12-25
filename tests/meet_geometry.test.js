const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const path = require('path');
const ts=require(path.join(__dirname,'..','frontend/node_modules/typescript'));
function loadModule(rel){const src=fs.readFileSync(path.join(__dirname,'..',rel),'utf8');const out=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;const m={exports:{}};new Function('module','exports','require',out)(m,m.exports,()=>{throw new Error('unstubbed')});return m.exports;}
const RS=loadModule('frontend/src/utils/routeSplit.ts');
// Loop route: passes near partner early (index1) and truly at index4
const loop=[[0,0],[0.001,0.001],[0.002,0],[0.003,0.001],[0.001,0.0012],[0.005,0.002]];
test('leg boundary beats wrong-segment loop projection',()=>{
  const legs=RS.splitMeetRoute(loop,{latitude:0.001,longitude:0.001},4);
  assert.equal(legs.seamIndex,4);
  assert.deepEqual(legs.toWaypoint[legs.toWaypoint.length-1],[0.001,0.0012]);
  assert.deepEqual(legs.afterWaypoint[0],[0.001,0.0012]);
});
test('off-road partner >25m gets dashed connector seam->puck',()=>{
  const coords=[[73.85,18.52],[73.86,18.52],[73.87,18.52]];
  const legs=RS.splitMeetRoute(coords,{latitude:18.523,longitude:73.86},1);
  assert.ok(legs.connectorGapMeters>25); assert.ok(legs.connector);
  assert.deepEqual(legs.connector[1],[73.86,18.523]);
});
test('partner on seam: no connector',()=>{
  const coords=[[73.85,18.52],[73.86,18.52],[73.87,18.52]];
  const legs=RS.splitMeetRoute(coords,{latitude:18.52,longitude:73.86},1);
  assert.equal(legs.connector,null);
});
test('fallback projection monotonic floor prevents backward seam',()=>{
  const legs=RS.splitMeetRoute(loop,{latitude:0.001,longitude:0.001},null,3);
  assert.ok(legs.seamIndex>=3);
});
test('legBoundaryIndexByDistance finds OSRM seam',()=>{
  const coords=[[0,0],[0.01,0],[0.02,0],[0.03,0]];
  const d=RS.haversineMeters(coords[0],coords[1])*2;
  assert.equal(RS.legBoundaryIndexByDistance(coords,d),2);
  assert.equal(RS.legBoundaryIndexByDistance(coords,0),null);
});
test('degenerate/stale inputs safe',()=>{
  assert.equal(RS.splitMeetRoute(null,{latitude:0,longitude:0},1).toWaypoint,null);
  assert.equal(RS.splitMeetRoute([[0,0],[1,1]],null,1).connector,null);
});
test('wiring: boundary from both engines, connector rendered, camera frames partner',()=>{
  const svc=fs.readFileSync(path.join(__dirname,'..','frontend/src/services/routingService.ts'),'utf8');
  const map=fs.readFileSync(path.join(__dirname,'..','frontend/src/components/DriveMap.tsx'),'utf8');
  assert.ok(svc.includes('legBoundaryIndex')); assert.ok(svc.includes('osrmLegBoundary'));
  assert.ok(map.includes('meet-connector-source')); assert.ok(map.includes('line-dasharray'));
  assert.ok(map.includes("partnerMapMode === 'meet'"));
});
