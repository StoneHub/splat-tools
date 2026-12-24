import test from 'node:test';
import assert from 'node:assert/strict';
import { syntheticScene, BOX, DECK } from './fixtures/synthetic.mjs';

const scene = syntheticScene();
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} not within ${tol} of ${b}`);

test('solid and free voxels', () => {
  assert.equal(scene.solidAt(3, 1.5, 0), true);        // inside the box
  assert.equal(scene.solidAt(-4, 3.1, 0), true);       // inside the deck
  assert.equal(scene.solidAt(0, 1.5, 0), false);       // open air
  assert.equal(scene.occAt(100, 0, 0), -1);            // outside the grid
});

test('ground height', () => {
  near(scene.groundAt(0, 0), 0, 1e-6);
  near(scene.groundAt(50, 50), 0, 1e-6);               // off the map: nearest valid cell
});

test('clearance is the distance to the nearest surface', () => {
  near(scene.clearance([0, 1.5, 0]), 1.5, 0.3);        // ground is 1.5 below, box 2 away
  near(scene.clearance([3, 1.5, 0]), 0, 1e-6);         // inside the box
  near(scene.clearance([-4, 1.5, 0]), 1.5, 0.3);       // midway between ground and deck
});

test('raycast hits solids and reports void', () => {
  near(scene.raycast([0, 1.5, 0], [1, 0, 0]), BOX.x[0], 0.3);
  near(scene.raycast([0, 1.5, 0], [0, -1, 0]), 1.5, 0.3);
  assert.equal(scene.raycast([0, 1.5, 0], [0, 1, 0]), Infinity);     // open sky
  near(scene.raycast([-4, 1, 0], [0, 1, 0]), DECK.y[0] - 1, 0.3);    // deck overhead
  near(scene.raycast([0, 30, 0], [0, -1, 0]), 30, 0.3);              // starts outside the grid
});

test('ceiling and floor', () => {
  near(scene.ceilingAbove(-4, 1, 0), DECK.y[0], 0.26);
  assert.equal(scene.ceilingAbove(0, 1, 0), Infinity);
  near(scene.floorBelow(0, 1, 0), 0, 0.26);
});
