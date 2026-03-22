// ============================================================
// ECHOES — Grid Renderer
// Viv (Opie) — 2026-03-22
//
// Public API for audio engine integration:
//   window.Grid               — tile grid, .get(col, row), .isWalkable(col, row)
//   window.Player             — { x, y, facing } live state
//   window.onPlayerMove(fn)   — fires { prevX, prevY, newX, newY, facing } on each step
//   window.setHeartbeatBPM(n) — fallback BPM for pulse ring (overridden by setBeatPhase)
//   window.setBeatPhase(0..1) — authoritative beat phase from audio engine; call each frame
// ============================================================

// ─────────────────────────────────────────────
//  CONSTANTS
// ─────────────────────────────────────────────
const VIEWPORT_COLS   = 20;
const VIEWPORT_ROWS   = 15;
const TILE_SIZE       = 40;
const CANVAS_W        = VIEWPORT_COLS * TILE_SIZE; // 800
const CANVAS_H        = VIEWPORT_ROWS * TILE_SIZE; // 600
const FOG_RADIUS      = 3;          // tiles
const DUNGEON_W       = 60;         // world tiles wide
const DUNGEON_H       = 40;         // world tiles tall
const WALL_GLOW_ALPHA = 0.18;
const RIPPLE_DURATION = 300;        // ms
const PULSE_BPM_DEFAULT = 80;

// Tile type constants
const TILE = { VOID: 0, WALL: 1, FLOOR: 2 };

// ─────────────────────────────────────────────
//  DUNGEON GENERATION
// ─────────────────────────────────────────────
function generateDungeon(w, h) {
  const grid = Array.from({ length: h }, () => new Array(w).fill(TILE.VOID));

  const rooms = [];

  function carveRoom(x, y, rw, rh) {
    for (let row = y; row < y + rh; row++) {
      for (let col = x; col < x + rw; col++) {
        if (row >= 0 && row < h && col >= 0 && col < w) {
          grid[row][col] = TILE.FLOOR;
        }
      }
    }
  }

  function carveHCorridor(x1, x2, y) {
    const minX = Math.min(x1, x2);
    const maxX = Math.max(x1, x2);
    for (let x = minX; x <= maxX; x++) {
      if (y >= 0 && y < h && x >= 0 && x < w) grid[y][x] = TILE.FLOOR;
    }
  }

  function carveVCorridor(y1, y2, x) {
    const minY = Math.min(y1, y2);
    const maxY = Math.max(y1, y2);
    for (let y = minY; y <= maxY; y++) {
      if (y >= 0 && y < h && x >= 0 && x < w) grid[y][x] = TILE.FLOOR;
    }
  }

  // Define rooms as { x, y, w, h }
  const roomDefs = [
    { x:  4, y:  3, w:  8, h:  6 },  // start room
    { x: 18, y:  2, w:  7, h:  5 },  // top right
    { x: 32, y:  5, w: 10, h:  7 },  // center
    { x: 16, y: 16, w:  9, h:  6 },  // bottom center
    { x:  3, y: 18, w:  7, h:  7 },  // bottom left
    { x: 44, y:  3, w:  8, h:  6 },  // far right top
    { x: 42, y: 16, w: 10, h:  8 },  // far right bottom
    { x: 28, y: 24, w:  8, h:  6 },  // bottom right
  ];

  roomDefs.forEach(r => {
    carveRoom(r.x, r.y, r.w, r.h);
    rooms.push({
      cx: Math.floor(r.x + r.w / 2),
      cy: Math.floor(r.y + r.h / 2),
    });
  });

  // Connect rooms in sequence with L-shaped corridors
  for (let i = 1; i < rooms.length; i++) {
    const prev = rooms[i - 1];
    const curr = rooms[i];
    // Horizontal then vertical
    carveHCorridor(prev.cx, curr.cx, prev.cy);
    carveVCorridor(prev.cy, curr.cy, curr.cx);
  }

  // Add walls around all floor tiles
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      if (grid[row][col] === TILE.FLOOR) {
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            const nr = row + dr;
            const nc = col + dc;
            if (nr >= 0 && nr < h && nc >= 0 && nc < w && grid[nr][nc] === TILE.VOID) {
              grid[nr][nc] = TILE.WALL;
            }
          }
        }
      }
    }
  }

  return grid;
}

// ─────────────────────────────────────────────
//  GRID (exported)
// ─────────────────────────────────────────────
const Grid = {
  width: DUNGEON_W,
  height: DUNGEON_H,
  tiles: generateDungeon(DUNGEON_W, DUNGEON_H),

  get(col, row) {
    if (col < 0 || col >= this.width || row < 0 || row >= this.height) {
      return TILE.VOID;
    }
    return this.tiles[row][col];
  },

  isWalkable(col, row) {
    return this.get(col, row) === TILE.FLOOR;
  },
};

// ─────────────────────────────────────────────
//  PLAYER (exported)
// ─────────────────────────────────────────────
const Player = {
  x: 8,    // world tile col (center of start room)
  y: 6,    // world tile row
  facing: 'up',  // 'up' | 'down' | 'left' | 'right'
};

// Ensure player spawns on a floor tile
(function findSpawnPoint() {
  for (let row = 0; row < DUNGEON_H; row++) {
    for (let col = 0; col < DUNGEON_W; col++) {
      if (Grid.get(col, row) === TILE.FLOOR) {
        Player.x = col + 2;
        Player.y = row + 2;
        if (Grid.isWalkable(Player.x, Player.y)) return;
      }
    }
  }
})();

// ─────────────────────────────────────────────
//  CALLBACKS & HOOKS (exported)
// ─────────────────────────────────────────────
const _moveCallbacks = [];

function onPlayerMove(callback) {
  _moveCallbacks.push(callback);
}

let _heartbeatBPM = PULSE_BPM_DEFAULT;
let _externalBeatPhase = null; // if set by audio engine, overrides internal accumulation

function setHeartbeatBPM(bpm) {
  _heartbeatBPM = bpm;
}

// Call this every frame from the audio engine with the authoritative beat phase (0–1).
// When set, the renderer's internal pulse accumulator is bypassed.
function setBeatPhase(phase) {
  _externalBeatPhase = phase;
}

function _fireMove(prevX, prevY, newX, newY, facing) {
  _moveCallbacks.forEach(cb => cb({ prevX, prevY, newX, newY, facing }));
}

// ─────────────────────────────────────────────
//  RIPPLES
// ─────────────────────────────────────────────
const ripples = [];

function spawnRipple(worldX, worldY) {
  ripples.push({
    worldX,
    worldY,
    startTime: performance.now(),
    duration: RIPPLE_DURATION,
  });
}

// ─────────────────────────────────────────────
//  INPUT
// ─────────────────────────────────────────────
const keysPressed = new Set();

document.addEventListener('keydown', (e) => {
  if (keysPressed.has(e.code)) return; // prevent repeat
  keysPressed.add(e.code);

  let dx = 0, dy = 0, facing = Player.facing;

  switch (e.code) {
    case 'ArrowUp':    case 'KeyW': dy = -1; facing = 'up';    break;
    case 'ArrowDown':  case 'KeyS': dy =  1; facing = 'down';  break;
    case 'ArrowLeft':  case 'KeyA': dx = -1; facing = 'left';  break;
    case 'ArrowRight': case 'KeyD': dx =  1; facing = 'right'; break;
    default: return;
  }

  e.preventDefault();

  const nx = Player.x + dx;
  const ny = Player.y + dy;

  Player.facing = facing;

  if (Grid.isWalkable(nx, ny)) {
    const prevX = Player.x;
    const prevY = Player.y;
    spawnRipple(prevX, prevY);
    Player.x = nx;
    Player.y = ny;
    _fireMove(prevX, prevY, nx, ny, facing);
  }
});

document.addEventListener('keyup', (e) => {
  keysPressed.delete(e.code);
});

// ─────────────────────────────────────────────
//  CANVAS SETUP
// ─────────────────────────────────────────────
const canvas = document.getElementById('game');
canvas.width  = CANVAS_W;
canvas.height = CANVAS_H;
const ctx = canvas.getContext('2d');

// ─────────────────────────────────────────────
//  FOG OF WAR — smooth radial mask
// ─────────────────────────────────────────────
function getFogAlpha(distTiles) {
  // 1.0 = fully visible, 0.0 = invisible
  const inner = FOG_RADIUS - 0.8;
  const outer = FOG_RADIUS + 0.5;
  if (distTiles <= inner) return 1.0;
  if (distTiles >= outer) return 0.0;
  return 1.0 - (distTiles - inner) / (outer - inner);
}

// ─────────────────────────────────────────────
//  WALL GLOW PULSE
// ─────────────────────────────────────────────
let wallPulsePhase = 0;
const WALL_PULSE_SPEED = 0.8; // radians per second

// ─────────────────────────────────────────────
//  PLAYER PULSE RING
// ─────────────────────────────────────────────
let pulsePhase = 0;

// ─────────────────────────────────────────────
//  RENDER
// ─────────────────────────────────────────────
function worldToScreen(worldCol, worldRow) {
  // Camera centers on player
  const camOffsetX = (VIEWPORT_COLS / 2) * TILE_SIZE - Player.x * TILE_SIZE - TILE_SIZE / 2;
  const camOffsetY = (VIEWPORT_ROWS / 2) * TILE_SIZE - Player.y * TILE_SIZE - TILE_SIZE / 2;
  return {
    sx: worldCol * TILE_SIZE + camOffsetX,
    sy: worldRow * TILE_SIZE + camOffsetY,
  };
}

function screenToWorld(sx, sy) {
  const camOffsetX = (VIEWPORT_COLS / 2) * TILE_SIZE - Player.x * TILE_SIZE - TILE_SIZE / 2;
  const camOffsetY = (VIEWPORT_ROWS / 2) * TILE_SIZE - Player.y * TILE_SIZE - TILE_SIZE / 2;
  return {
    col: (sx - camOffsetX) / TILE_SIZE,
    row: (sy - camOffsetY) / TILE_SIZE,
  };
}

let lastTime = 0;

function render(timestamp) {
  const dt = (timestamp - lastTime) / 1000; // seconds
  lastTime = timestamp;

  // Update phases
  wallPulsePhase += WALL_PULSE_SPEED * dt;
  if (_externalBeatPhase !== null) {
    // Audio engine owns the beat — map 0..1 phase to 0..2π
    pulsePhase = _externalBeatPhase * 2 * Math.PI;
  } else {
    const bpsHeart = _heartbeatBPM / 60;
    pulsePhase += bpsHeart * 2 * Math.PI * dt;
  }

  const wallPulse = 0.5 + 0.5 * Math.sin(wallPulsePhase); // 0..1

  // ── 1. Black base ──
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

  // Determine visible world tiles (those that appear on screen)
  const topLeft     = screenToWorld(0, 0);
  const bottomRight = screenToWorld(CANVAS_W, CANVAS_H);

  const colStart = Math.floor(topLeft.col) - 1;
  const colEnd   = Math.ceil(bottomRight.col) + 1;
  const rowStart = Math.floor(topLeft.row) - 1;
  const rowEnd   = Math.ceil(bottomRight.row) + 1;

  // ── 2. Floor tiles with fog of war ──
  for (let row = rowStart; row <= rowEnd; row++) {
    for (let col = colStart; col <= colEnd; col++) {
      const tile = Grid.get(col, row);
      if (tile !== TILE.FLOOR) continue;

      const distTiles = Math.sqrt(
        (col - Player.x) ** 2 + (row - Player.y) ** 2
      );
      const fogAlpha = getFogAlpha(distTiles);
      if (fogAlpha <= 0) continue;

      const { sx, sy } = worldToScreen(col, row);

      ctx.save();
      ctx.globalAlpha = fogAlpha;

      // Faint grid lines — no fill
      ctx.strokeStyle = '#111111';
      ctx.lineWidth = 0.5;
      ctx.strokeRect(sx, sy, TILE_SIZE, TILE_SIZE);

      ctx.restore();
    }
  }

  // ── 3. Wall resonance glow ──
  for (let row = rowStart; row <= rowEnd; row++) {
    for (let col = colStart; col <= colEnd; col++) {
      const tile = Grid.get(col, row);
      if (tile !== TILE.WALL) continue;

      // Only glow if adjacent to a visible floor tile
      let maxFogAlpha = 0;
      const dirs = [[-1,0],[1,0],[0,-1],[0,1]];
      for (const [dr, dc] of dirs) {
        if (Grid.get(col + dc, row + dr) === TILE.FLOOR) {
          const distTiles = Math.sqrt(
            (col - Player.x) ** 2 + (row - Player.y) ** 2
          );
          const fa = getFogAlpha(distTiles - 0.5);
          if (fa > maxFogAlpha) maxFogAlpha = fa;
        }
      }
      if (maxFogAlpha <= 0) continue;

      const { sx, sy } = worldToScreen(col, row);
      const cx = sx + TILE_SIZE / 2;
      const cy = sy + TILE_SIZE / 2;

      const glowAlpha = maxFogAlpha * WALL_GLOW_ALPHA * (0.7 + 0.3 * wallPulse);

      ctx.save();
      ctx.globalAlpha = glowAlpha;
      const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, TILE_SIZE * 1.2);
      grad.addColorStop(0, '#334455');
      grad.addColorStop(1, 'transparent');
      ctx.fillStyle = grad;
      ctx.fillRect(sx - TILE_SIZE * 0.2, sy - TILE_SIZE * 0.2, TILE_SIZE * 1.4, TILE_SIZE * 1.4);
      ctx.restore();
    }
  }

  // ── 4. Footstep ripples ──
  const now = performance.now();
  for (let i = ripples.length - 1; i >= 0; i--) {
    const r = ripples[i];
    const elapsed = now - r.startTime;
    if (elapsed >= r.duration) {
      ripples.splice(i, 1);
      continue;
    }

    const progress = elapsed / r.duration; // 0..1
    const radius   = TILE_SIZE * 0.3 + progress * TILE_SIZE * 1.4;
    const alpha    = 0.15 * (1 - progress);

    const { sx, sy } = worldToScreen(r.worldX, r.worldY);
    const cx = sx + TILE_SIZE / 2;
    const cy = sy + TILE_SIZE / 2;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // ── 5. Player ──
  const { sx: psx, sy: psy } = worldToScreen(Player.x, Player.y);
  const pcx = psx + TILE_SIZE / 2;
  const pcy = psy + TILE_SIZE / 2;

  // Pulse ring — heartbeat oscillation
  const pulseT  = (Math.sin(pulsePhase) + 1) / 2; // 0..1
  const ringMin = TILE_SIZE * 0.55;
  const ringMax = TILE_SIZE * 0.85;
  const ringRadius = ringMin + (ringMax - ringMin) * pulseT;
  const ringAlpha  = 0.5 + 0.5 * pulseT;

  ctx.save();
  ctx.globalAlpha = ringAlpha;
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(pcx, pcy, ringRadius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  // Player triangle (white, 12px, facing direction)
  const TRI = 12;
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.translate(pcx, pcy);

  const angle = { up: 0, down: Math.PI, left: -Math.PI / 2, right: Math.PI / 2 };
  ctx.rotate(angle[Player.facing] || 0);

  ctx.beginPath();
  ctx.moveTo(0, -TRI);           // tip
  ctx.lineTo(-TRI * 0.7, TRI * 0.6); // bottom left
  ctx.lineTo( TRI * 0.7, TRI * 0.6); // bottom right
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // ── HUD ──
  // Title — top center
  ctx.save();
  ctx.font = '14px monospace';
  ctx.fillStyle = '#333333';
  ctx.textAlign = 'center';
  ctx.fillText('ECHOES', CANVAS_W / 2, 22);
  ctx.restore();

  // Bottom left: heartbeat bar placeholder
  const barX = 16;
  const barY = CANVAS_H - 32;
  ctx.save();
  ctx.fillStyle = '#333333';
  ctx.fillRect(barX, barY, 120, 4);
  ctx.restore();

  // Bottom left: FLOOR 1
  ctx.save();
  ctx.font = '12px monospace';
  ctx.fillStyle = '#666666';
  ctx.textAlign = 'left';
  ctx.fillText('FLOOR 1', barX, CANVAS_H - 14);
  ctx.restore();

  requestAnimationFrame(render);
}

// ─────────────────────────────────────────────
//  BOOT
// ─────────────────────────────────────────────
requestAnimationFrame((ts) => {
  lastTime = ts;
  render(ts);
});

// ─────────────────────────────────────────────
//  EXPORTS (for audio engine integration)
// ─────────────────────────────────────────────
window.Grid          = Grid;
window.Player        = Player;
window.onPlayerMove  = onPlayerMove;
window.setHeartbeatBPM = setHeartbeatBPM;
window.setBeatPhase = setBeatPhase;