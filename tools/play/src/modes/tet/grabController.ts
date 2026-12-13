import * as THREE from 'three';
import {
  buildTetTopology,
  type BodyReadbackStream,
  type GrabHandle,
  type SoftBody
} from 'nedo-web-sim';
import type { TetCageData } from './types';

export interface TetGrabStartResult {
  readonly hitPoint: THREE.Vector3;
  readonly vertexIndex: number;
}

export class SoftBodyGrabController {
  private readonly body: SoftBody;
  private readonly surfaceFaces: Uint32Array;
  private readonly livePositions: Float32Array;
  private readonly stream: BodyReadbackStream;

  private readonly raycaster = new THREE.Raycaster();
  private readonly dragPlane = new THREE.Plane();
  private readonly hitPoint = new THREE.Vector3();
  private readonly targetPoint = new THREE.Vector3();
  private readonly camDir = new THREE.Vector3();
  private readonly v0 = new THREE.Vector3();
  private readonly v1 = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  private readonly triHit = new THREE.Vector3();

  private activeGrab: GrabHandle | null = null;
  private activeVertex = -1;
  private frameCounter = 0;

  readonly gizmoGroup = new THREE.Group();
  private readonly anchorMesh: THREE.Mesh;
  private readonly targetMesh: THREE.Mesh;
  private readonly lineGeo: THREE.BufferGeometry;
  private readonly lineMat: THREE.LineBasicMaterial;
  private readonly linePositions = new Float32Array(6);

  constructor(body: SoftBody, cage: TetCageData) {
    this.body = body;
    const topo = buildTetTopology(cage.positions, cage.tetrahedra);
    this.surfaceFaces = topo.surfaceFaces;
    this.livePositions = new Float32Array(cage.positions);
    this.stream = body.createReadbackStream({ ringSize: 3 });

    const sphereGeo = new THREE.SphereGeometry(0.016, 14, 14);
    this.anchorMesh = new THREE.Mesh(
      sphereGeo,
      new THREE.MeshBasicMaterial({ color: 0xf472b6 })
    );
    this.targetMesh = new THREE.Mesh(
      sphereGeo,
      new THREE.MeshBasicMaterial({ color: 0x38bdf8 })
    );
    this.lineGeo = new THREE.BufferGeometry();
    this.lineGeo.setAttribute('position', new THREE.BufferAttribute(this.linePositions, 3));
    this.lineMat = new THREE.LineBasicMaterial({ color: 0x7dd3fc, transparent: true, opacity: 0.85 });
    const line = new THREE.Line(this.lineGeo, this.lineMat);
    this.gizmoGroup.add(this.anchorMesh, this.targetMesh, line);
    this.gizmoGroup.visible = false;
  }

  get isGrabbing(): boolean {
    return this.activeGrab !== null;
  }

  syncFromGpu(encoder?: GPUCommandEncoder): void {
    this.stream.consumeLatest(this.livePositions);
    this.frameCounter++;
    if ((this.frameCounter & 1) === 0 || this.activeGrab !== null) {
      this.stream.scheduleReadback(encoder);
    }

    if (this.activeGrab !== null && this.activeVertex >= 0) {
      const vi = this.activeVertex * 3;
      const ax = this.livePositions[vi];
      const ay = this.livePositions[vi + 1];
      const az = this.livePositions[vi + 2];
      this.anchorMesh.position.set(ax, ay, az);
      this.targetMesh.position.copy(this.targetPoint);
      this.linePositions[0] = ax;
      this.linePositions[1] = ay;
      this.linePositions[2] = az;
      this.linePositions[3] = this.targetPoint.x;
      this.linePositions[4] = this.targetPoint.y;
      this.linePositions[5] = this.targetPoint.z;
      (this.lineGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
      this.gizmoGroup.visible = true;
    } else {
      this.gizmoGroup.visible = false;
    }
  }

  notifyReset(restPositions: Float32Array): void {
    this.release();
    this.livePositions.set(restPositions);
  }

  tryGrab(ndc: THREE.Vector2, camera: THREE.Camera): TetGrabStartResult | null {
    this.stream.consumeLatest(this.livePositions);
    this.raycaster.setFromCamera(ndc, camera);
    const ray = this.raycaster.ray;

    let bestDist = Infinity;
    let bestTri = -1;
    const bestPoint = new THREE.Vector3();

    const pos = this.livePositions;
    const faces = this.surfaceFaces;
    const faceCount = faces.length / 3;

    for (let f = 0; f < faceCount; f++) {
      const f3 = f * 3;
      const i0 = faces[f3] * 3;
      const i1 = faces[f3 + 1] * 3;
      const i2 = faces[f3 + 2] * 3;

      this.v0.set(pos[i0], pos[i0 + 1], pos[i0 + 2]);
      this.v1.set(pos[i1], pos[i1 + 1], pos[i1 + 2]);
      this.v2.set(pos[i2], pos[i2 + 1], pos[i2 + 2]);

      const hit = ray.intersectTriangle(this.v0, this.v1, this.v2, false, this.triHit);
      if (hit) {
        const d = ray.origin.distanceTo(hit);
        if (d < bestDist) {
          bestDist = d;
          bestTri = f;
          bestPoint.copy(hit);
        }
      }
    }

    if (bestTri === -1) return null;

    const f3 = bestTri * 3;
    const triVerts = [faces[f3], faces[f3 + 1], faces[f3 + 2]];
    let bestVert = triVerts[0];
    let bestVertDistSq = Infinity;
    for (const v of triVerts) {
      const dx = pos[v * 3] - bestPoint.x;
      const dy = pos[v * 3 + 1] - bestPoint.y;
      const dz = pos[v * 3 + 2] - bestPoint.z;
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq < bestVertDistSq) {
        bestVertDistSq = dSq;
        bestVert = v;
      }
    }

    this.release();
    this.hitPoint.copy(bestPoint);
    this.targetPoint.copy(bestPoint);
    camera.getWorldDirection(this.camDir);
    this.dragPlane.setFromNormalAndCoplanarPoint(this.camDir.negate(), this.hitPoint);

    this.activeVertex = bestVert;
    this.activeGrab = this.body.grab(bestVert, [bestPoint.x, bestPoint.y, bestPoint.z], {
      radius: 0.11,
      stiffness: 800,
      damping: 22,
      maxForce: 220
    });

    return { hitPoint: bestPoint, vertexIndex: bestVert };
  }

  moveGrab(ndc: THREE.Vector2, camera: THREE.Camera): void {
    if (!this.activeGrab) return;
    this.raycaster.setFromCamera(ndc, camera);
    if (this.raycaster.ray.intersectPlane(this.dragPlane, this.targetPoint)) {
      this.targetPoint.y = Math.max(0.04, Math.min(2.2, this.targetPoint.y));
      this.targetPoint.x = Math.max(-1.6, Math.min(1.6, this.targetPoint.x));
      this.targetPoint.z = Math.max(-1.6, Math.min(1.6, this.targetPoint.z));
      this.activeGrab.setTarget([this.targetPoint.x, this.targetPoint.y, this.targetPoint.z]);
    }
  }

  release(): void {
    if (this.activeGrab) {
      this.activeGrab.release();
      this.activeGrab = null;
    }
    this.activeVertex = -1;
    this.gizmoGroup.visible = false;
  }

  dispose(): void {
    this.release();
    this.stream.dispose();
    this.lineGeo.dispose();
    this.lineMat.dispose();
    (this.anchorMesh.geometry as THREE.BufferGeometry).dispose();
    (this.anchorMesh.material as THREE.Material).dispose();
    (this.targetMesh.material as THREE.Material).dispose();
  }
}
