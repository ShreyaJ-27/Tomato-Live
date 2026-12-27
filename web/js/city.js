// The 3D city. Every shape is made here in code, so there are no models to download.
import * as THREE from '../vendor/three-0.170.0.module.min.js';
import { HOMES, KITCHENS, pointAt } from './road.js';
import { nextStop, world } from './world.js';

const C = {
  blue: 0x2a12f5, tomato: 0xff4a1c, corn: 0xffc02e, pink: 0xff9bd2, leaf: 0x12924a,
  white: 0xffffff, ink: 0x120a3d, bun: 0xf79a2e, choc: 0x6b2c1a, stem: 0x9fd36a,
};

export function createCity(canvas, calm, tooSlow) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.NoToneMapping;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(C.blue);
  const camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 200);
  const look = new THREE.Vector3();

  scene.add(new THREE.HemisphereLight(0xffffff, 0x8f7cff, 2.1));
  const sun = new THREE.DirectionalLight(0xffffff, 2.3);
  sun.position.set(-14, 26, 12);
  sun.castShadow = true;
  Object.assign(sun.shadow.camera, { left: -24, right: 24, top: 24, bottom: -24, far: 80 });
  sun.shadow.radius = 5;
  scene.add(sun);

  // ---- small helpers
  const materials = {};
  const paint = (colour) => (materials[colour] ??= new THREE.MeshStandardMaterial({ color: colour, roughness: 0.55 }));
  const mesh = (geometry, colour, position = [0, 0, 0], scale = 1, rotation) => {
    const m = new THREE.Mesh(geometry, paint(colour));
    m.position.set(...position);
    if (Array.isArray(scale)) m.scale.set(...scale); else m.scale.setScalar(scale);
    if (rotation) m.rotation.set(...rotation);
    m.castShadow = true;
    m.receiveShadow = true;
    return m;
  };
  const G = {
    ball: new THREE.SphereGeometry(1, 32, 24),
    dome: new THREE.SphereGeometry(1, 36, 18, 0, 7, 0, Math.PI / 2),
    cylinder: new THREE.CylinderGeometry(1, 1, 1, 36),
    cone: new THREE.ConeGeometry(1, 1, 28),
    ring: new THREE.TorusGeometry(1, 0.45, 18, 44),
    capsule: new THREE.CapsuleGeometry(1, 1, 8, 20),
    box: new THREE.BoxGeometry(1, 1, 1),
    wheel: new THREE.TorusGeometry(0.2, 0.085, 10, 22),
  };
  const put = (x, z, scale, ...parts) => {
    const group = new THREE.Group();
    group.add(...parts);
    group.position.set(x, 0, z);
    group.scale.setScalar(scale);
    scene.add(group);
    return group;
  };

  // ---- ground and road
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.ShadowMaterial({ color: 0x0b0466, opacity: 0.42 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);
  class Road extends THREE.Curve {
    getPoint(t, target = new THREE.Vector3()) {
      const p = pointAt(t);
      return target.set(p.x, 0, p.z);
    }
  }
  scene.add(mesh(new THREE.TubeGeometry(new Road(), 420, 0.62, 16, true), C.corn, [0, 0.1, 0], [1, 0.55, 1]));

  // ---- food
  const door = (z, s = 1) => [
    mesh(G.cylinder, C.ink, [0, 0.5 * s, z - 0.12], [0.36 * s, 0.3, 0.36 * s], [Math.PI / 2, 0, 0]),
    mesh(G.box, C.ink, [0, 0.25 * s, z - 0.12], [0.72 * s, 0.5 * s, 0.3]),
  ];
  const tomato = (x, z, s) => {
    const crown = new THREE.Group();
    for (let i = 0; i < 5; i += 1) {
      const arm = new THREE.Group();
      const leaf = mesh(G.cone, C.leaf, [0.45, 0, 0], [0.22, 0.9, 0.1]);
      leaf.rotation.z = -1.35;
      arm.add(leaf);
      arm.rotation.y = i * 1.257;
      crown.add(arm);
    }
    crown.add(mesh(G.cylinder, C.leaf, [0, 0.3, 0], [0.1, 0.7, 0.1], [0, 0, 0.2]));
    crown.position.y = 2.5;
    return put(x, z, s, mesh(G.ball, C.tomato, [0, 1.25, 0], [1.6, 1.3, 1.6]), crown, ...door(1.5, 1.15));
  };
  const burger = (x, z, s) => {
    const parts = [
      mesh(G.cylinder, C.bun, [0, 0.4, 0], [1.6, 0.6, 1.6]), mesh(G.cylinder, C.leaf, [0, 0.82, 0], [1.8, 0.2, 1.8]),
      mesh(G.cylinder, C.choc, [0, 1.15, 0], [1.62, 0.46, 1.62]), mesh(G.box, C.corn, [0, 1.44, 0], [2.6, 0.12, 2.6], [0, 0.6, 0]),
      mesh(G.cylinder, C.tomato, [0, 1.62, 0], [1.55, 0.22, 1.55]), mesh(G.dome, C.bun, [0, 1.74, 0], [1.7, 1.25, 1.7]),
    ];
    for (let i = 0; i < 14; i += 1) {
      const a = i * 2.4;
      const r = 0.25 + i * 0.075;
      const y = 1.74 + 1.25 * Math.sqrt(Math.max(0, 1 - (r / 1.7) ** 2));
      parts.push(mesh(G.ball, C.white, [Math.cos(a) * r, y, Math.sin(a) * r], [0.1, 0.06, 0.06], [0, a, 0]));
    }
    return put(x, z, s, ...parts);
  };
  const donuts = (x, z, s) => put(x, z, s, ...[C.pink, C.choc, C.white].flatMap((icing, i) => {
    const y = 0.45 + i * 0.8;
    const q = 1 - i * 0.12;
    return [
      mesh(G.ring, C.bun, [0, y, 0], [q, q, 0.95], [Math.PI / 2, 0, 0]),
      mesh(G.ring, icing, [0, y + 0.14, 0], [q * 1.02, q * 1.02, 0.8], [Math.PI / 2, 0, 0]),
    ];
  }));
  const pizza = (x, z, s, turn) => {
    const shape = new THREE.Shape();
    shape.moveTo(0, 0);
    shape.lineTo(-1.5, 3.6);
    shape.quadraticCurveTo(0, 4.2, 1.5, 3.6);
    shape.closePath();
    const slice = new THREE.ExtrudeGeometry(shape, { depth: 0.3, bevelSize: 0.12, bevelThickness: 0.1, bevelSegments: 4 });
    const group = put(x, z, s, mesh(slice, C.corn), mesh(G.capsule, C.bun, [0, 3.85, 0.16], [0.36, 1.15, 0.36], [0, 0, Math.PI / 2]),
      ...[[0, 1.6], [-0.55, 2.7], [0.6, 2.9]].map(([a, b]) => mesh(G.cylinder, C.tomato, [a, b, 0.45], [0.36, 0.12, 0.36], [Math.PI / 2, 0, 0])));
    group.rotation.set(-0.12, turn, 0);
    group.position.y = 0.1;
  };
  const pepper = (x, z, s, colour) => put(x, z, s,
    ...[0, 1, 2, 3].map((i) => {
      const a = i * 1.571 + 0.4;
      return mesh(G.capsule, colour, [Math.cos(a) * 0.48, 1.15, Math.sin(a) * 0.48], [0.62, 0.72, 0.62]);
    }),
    mesh(G.cylinder, C.leaf, [0.08, 2.45, 0], [0.14, 0.7, 0.14], [0, 0, -0.25]), ...door(1.02, 0.9));
  const broccoli = (x, z, s) => put(x, z, s, mesh(G.cylinder, C.stem, [0, 0.45, 0], [0.24, 0.9, 0.24]),
    mesh(G.ball, C.leaf, [0, 1.25, 0], 0.62), mesh(G.ball, C.leaf, [0.5, 1.05, 0.1], 0.44),
    mesh(G.ball, C.leaf, [-0.46, 1.08, 0.16], 0.46), mesh(G.ball, C.leaf, [0.05, 1.05, 0.5], 0.42));

  const [k1, k2, k3] = KITCHENS;
  const kitchens = [tomato(k1.x, k1.z, 1.25), burger(k2.x, k2.z, 1.1), donuts(k3.x, k3.z, 1.05)];
  const kitchenSize = [1.25, 1.1, 1.05];
  pepper(HOMES[0].x, HOMES[0].z, 1.1, C.corn);
  pepper(HOMES[1].x, HOMES[1].z, 0.85, C.pink);
  pepper(HOMES[2].x, HOMES[2].z, 1.1, C.tomato);
  pizza(7.6, 2.4, 0.95, 0.55);
  donuts(3.6, 12.6, 0.9);
  burger(-10, 12, 0.8);
  tomato(14.4, 8.4, 0.95);
  [[-13.4, -1], [-10.5, -5.4], [-5.4, -9.4], [1.5, -8.4], [8.4, -6.6], [9.2, -0.2], [13.6, 1.6], [4.2, 7.7],
    [-2.9, 8.4], [-8.8, 7.8], [-13.6, 8.2], [9.6, 10.4], [-1.4, -4.6], [6.4, 4.9]]
    .forEach(([x, z], i) => broccoli(x, z, 0.75 + (i % 3) * 0.16));

  // ---- scooters
  const scooters = world.riders.map((_, i) => {
    const colour = [C.tomato, C.pink, C.white][i % 3];
    const group = put(0, 0, 1.15,
      mesh(G.wheel, C.ink, [0, 0.2, 0.5], 1, [0, Math.PI / 2, 0]), mesh(G.wheel, C.ink, [0, 0.2, -0.48], 1, [0, Math.PI / 2, 0]),
      mesh(G.box, colour, [0, 0.36, -0.02], [0.32, 0.14, 0.9]), mesh(G.capsule, colour, [0, 0.62, 0.46], [0.1, 0.28, 0.1], [-0.25, 0, 0]),
      mesh(G.box, C.white, [0, 0.85, -0.42], [0.56, 0.52, 0.5]), mesh(G.capsule, C.ink, [0, 0.86, 0.02], [0.19, 0.2, 0.19]),
      mesh(G.ball, colour, [0, 1.38, 0.06], 0.25));
    return { group, angle: null };
  });

  // ---- signals: who has the offer, which home is waiting
  const flat = (geometry) => {
    const m = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: C.white, transparent: true }));
    m.rotation.x = -Math.PI / 2;
    m.visible = false;
    scene.add(m);
    return m;
  };
  const halo = flat(new THREE.TorusGeometry(1, 0.1, 10, 56));
  const wave = flat(new THREE.TorusGeometry(1, 0.035, 8, 90));
  const pin = put(0, 0, 1, mesh(G.cone, C.white, [0, 0.6, 0], [0.42, 1.2, 0.42], [Math.PI, 0, 0]),
    mesh(G.ball, C.white, [0, 1.4, 0], 0.6), mesh(G.ball, C.tomato, [0.24, 1.48, 0.38], 0.32));
  pin.visible = false;

  // ---- camera
  let mouseX = 0;
  let sway = 0;
  addEventListener('pointermove', (event) => { mouseX = event.clientX / innerWidth - 0.5; }, { passive: true });
  let quality = Math.min(devicePixelRatio, 2);
  const resize = () => {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const aspect = width / height;
    renderer.setPixelRatio(quality);
    renderer.setSize(width, height, false);
    const half = aspect > 1.25 ? Math.max(11.2, 20.5 / aspect) : aspect > 0.8 ? 14 : 15.5;
    Object.assign(camera, { top: half, bottom: -half, left: -half * aspect, right: half * aspect });
    if (aspect > 1.25) look.set(-5.2, 0, -3.6); else if (aspect > 0.8) look.set(-3, 0, -7); else look.set(0, 0, -5);
    camera.updateProjectionMatrix();
  };
  const small = Math.min(innerWidth, innerHeight) < 600;
  sun.shadow.mapSize.setScalar(small ? 1024 : 2048);
  new ResizeObserver(resize).observe(canvas);
  resize();

  // If frames are slow, draw fewer pixels first and then drop shadows.
  let slow = 0;
  const adapt = (dt) => {
    slow = Math.max(0, slow + (dt > 0.12 ? 4 : dt > 0.034 ? 1 : -0.5));
    if (slow < 45) return;
    slow = 0;
    if (quality > 1) quality = Math.max(1, quality - 0.5);
    else if (renderer.shadowMap.enabled) {
      renderer.shadowMap.enabled = false;
      sun.castShadow = false;
      scene.traverse((o) => { if (o.material) o.material.needsUpdate = true; });
    } else if (dt > 0.12) {
      tooSlow(); // under 8 frames a second at the lowest setting: the flat map serves them better
    }
    resize();
  };

  const target = new THREE.Vector3();
  return function draw(dt, seconds) {
    const order = world.focus;
    const live = order && !['DELIVERED', 'CANCELLED'].includes(order.status);
    scooters.forEach((scooter, i) => {
      const rider = world.riders[i];
      const here = pointAt(rider.t);
      const ahead = pointAt(rider.t + rider.dir * 0.004);
      const bounce = calm || !rider.moving ? 0 : Math.abs(Math.sin(seconds * 9 + i)) * 0.05;
      scooter.group.position.set(here.x, 0.42 + bounce, here.z);
      const wanted = Math.atan2(ahead.x - here.x, ahead.z - here.z);
      scooter.angle ??= wanted;
      const turn = Math.atan2(Math.sin(wanted - scooter.angle), Math.cos(wanted - scooter.angle));
      scooter.angle += turn * Math.min(1, dt * 8);
      scooter.group.rotation.y = scooter.angle;
      const size = nextStop(rider) || world.offer?.rider === rider ? 1.55 : 1.15;
      scooter.group.scale.lerp(target.setScalar(size), 0.12);
    });

    const chosen = world.offer?.rider ?? (live ? order.rider : null);
    halo.visible = !!chosen;
    if (chosen) {
      const at = pointAt(chosen.t);
      halo.position.set(at.x, 0.52, at.z);
      halo.scale.setScalar(1.15 + (calm ? 0 : Math.sin(seconds * 5) * 0.08));
    }
    const searching = live && order.status === 'READY' && !order.rider;
    wave.visible = !!searching;
    if (searching) {
      const k = KITCHENS[order.kitchen];
      const phase = (seconds * 0.7) % 1;
      wave.position.set(k.x, 0.5, k.z);
      wave.scale.setScalar(1.5 + phase * 9);
      wave.material.opacity = 1 - phase;
    }
    kitchens.forEach((group, i) => {
      const cooking = !calm && world.orders.some((o) => o.kitchen === i && o.status === 'ACCEPTED');
      const squash = cooking ? 1 + Math.sin(seconds * 10) * 0.035 : 1;
      group.scale.set(kitchenSize[i] * (2 - squash), kitchenSize[i] * squash, kitchenSize[i] * (2 - squash));
    });
    pin.visible = !!live;
    if (live) {
      const home = HOMES[order.home];
      pin.position.set(home.x, 2.9 + (calm ? 0 : Math.sin(seconds * 3) * 0.15), home.z);
    }

    sway += ((calm ? 0 : mouseX) - sway) * 0.05;
    camera.position.set(look.x + 18 + sway * 7, 22, look.z + 22 - sway * 5);
    camera.lookAt(look);
    renderer.render(scene, camera);
    adapt(dt);
  };
}
