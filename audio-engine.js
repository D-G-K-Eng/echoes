/**
 * ECHOES — Audio Engine v1
 * Heartbeat clock, beat-window detection, enemy sonic signatures.
 * Sample-accurate scheduling via AudioContext.currentTime.
 */

const AudioEngine = (() => {
  let ctx = null;
  let bpm = 80;
  let beatInterval = 60 / bpm;        // seconds per beat
  let nextBeatTime = 0;               // AudioContext time of next scheduled beat
  let beatCount = 0;
  let deafened = false;
  let deafenBeatsRemaining = 0;

  // Stamina
  let stamina = 10;
  const MAX_STAMINA = 10;

  // Beat window: ±75ms around each beat (150ms total)
  const BEAT_WINDOW_MS = 75;

  // Listeners
  const listeners = { beat: [], deafen: [], stamina: [] };

  // ─── Oscillator registry (enemy sigs) ───────────────────────────────────────
  const activeNodes = new Map(); // id → { osc, lfo, lfoGain, gainNode }

  // Enemy signature definitions — freq, waveform, lfoRate, lfoDepth (cents)
  const ENEMY_SIGS = {
    throb:  { freq: 80,   type: 'sine',     lfoRate: 0.5, lfoDepth: 0    },
    scatter:{ freq: 1200, type: 'sawtooth', lfoRate: 8,   lfoDepth: 0    },
    drone:  { freq: 400,  type: 'square',   lfoRate: 0,   lfoDepth: 0    },
    boss:   { freq: 300,  type: 'sine',     lfoRate: 0,   lfoDepth: 50   }, // depth in Hz, not cents
  };

  // Max audible distance (cells) and full-volume distance
  const MAX_DIST = 6;
  const FULL_DIST = 2;

  // ─── Init ────────────────────────────────────────────────────────────────────
  function init() {
    if (ctx) return;
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    nextBeatTime = ctx.currentTime + 0.1;
    scheduleBeat();
  }

  // ─── Beat Scheduler ──────────────────────────────────────────────────────────
  // Lookahead scheduling: schedule beats 200ms ahead, check every 100ms.
  const LOOKAHEAD = 0.2;   // seconds
  const CHECK_INTERVAL = 100; // ms

  function scheduleBeat() {
    while (nextBeatTime < ctx.currentTime + LOOKAHEAD) {
      fireBeat(nextBeatTime);
      nextBeatTime += beatInterval;
    }
    setTimeout(scheduleBeat, CHECK_INTERVAL);
  }

  function fireBeat(time) {
    beatCount++;

    // Tick deafen counter
    if (deafened) {
      deafenBeatsRemaining--;
      if (deafenBeatsRemaining <= 0) {
        deafened = false;
        emit('deafen', false);
      }
    }

    // Emit beat event with scheduled AudioContext time
    emit('beat', { count: beatCount, time, bpm });
  }

  // ─── Beat Window Detection ───────────────────────────────────────────────────
  /**
   * Call this when the player attempts a move.
   * Returns { onBeat: bool, timingMs: number (signed, + = late, - = early) }
   */
  function checkMove() {
    const now = ctx.currentTime;
    // Find nearest beat (could be previous or next)
    const sinceLast = now - (nextBeatTime - beatInterval);
    const toNext    = nextBeatTime - now;
    const nearest   = sinceLast < toNext ? -sinceLast : toNext; // negative = early
    const nearestMs = nearest * 1000;
    const onBeat = Math.abs(nearestMs) <= BEAT_WINDOW_MS;
    return { onBeat, timingMs: nearestMs };
  }

  /**
   * Commit a move result — deduct/regen stamina, trigger deafen if needed.
   * Call after checkMove() and after confirming the move happened.
   */
  function commitMove(onBeat) {
    if (onBeat) {
      stamina = Math.min(MAX_STAMINA, stamina + 1);
    } else {
      stamina = Math.max(0, stamina - 1);
      if (stamina === 0 && !deafened) {
        deafened = true;
        deafenBeatsRemaining = 2;
        emit('deafen', true);
      }
    }
    emit('stamina', stamina);
    return stamina;
  }

  // ─── Enemy Signature Spawning ─────────────────────────────────────────────
  /**
   * Spawn or update an enemy's sonic signature.
   * id: unique string per enemy instance
   * type: 'throb' | 'scatter' | 'drone' | 'boss'
   * distance: cell distance from player
   */
  function spawnSig(id, type, distance) {
    if (!ctx) return;
    if (deafened) return; // no sound when deafened

    // Remove existing node for this id if present
    removeSig(id);

    const sig = ENEMY_SIGS[type];
    if (!sig) return;

    const vol = distanceToVolume(distance);
    if (vol <= 0) return;

    const gainNode = ctx.createGain();
    gainNode.gain.setValueAtTime(vol, ctx.currentTime);
    gainNode.connect(ctx.destination);

    const osc = ctx.createOscillator();
    osc.type = sig.type;
    osc.frequency.setValueAtTime(sig.freq, ctx.currentTime);

    let lfo = null;
    let lfoGain = null;

    if (sig.lfoRate > 0) {
      lfo = ctx.createOscillator();
      lfo.frequency.setValueAtTime(sig.lfoRate, ctx.currentTime);
      lfoGain = ctx.createGain();
      // lfoDepth for boss = Hz deviation; for others = amplitude modulation depth
      lfoGain.gain.setValueAtTime(type === 'boss' ? sig.lfoDepth : 0.3, ctx.currentTime);
      lfo.connect(lfoGain);
      if (type === 'boss') {
        lfoGain.connect(osc.frequency);
      } else {
        lfoGain.connect(gainNode.gain);
      }
      lfo.start();
    }

    osc.connect(gainNode);
    osc.start();

    activeNodes.set(id, { osc, lfo, lfoGain, gainNode });
  }

  /**
   * Update volume for an existing sig based on new distance.
   */
  function updateSigDistance(id, distance) {
    const node = activeNodes.get(id);
    if (!node) return;
    const vol = distanceToVolume(distance);
    if (vol <= 0) {
      removeSig(id);
    } else {
      node.gainNode.gain.linearRampToValueAtTime(vol, ctx.currentTime + 0.05);
    }
  }

  /**
   * Drone telegraph: pitch up 1 semitone for 1 beat to signal incoming attack.
   */
  function droneAttackTelegraph(id) {
    const node = activeNodes.get(id);
    if (!node) return;
    const base = ENEMY_SIGS.drone.freq;
    const shifted = base * Math.pow(2, 1 / 12); // 1 semitone up
    node.osc.frequency.setValueAtTime(shifted, ctx.currentTime);
    node.osc.frequency.setValueAtTime(base, ctx.currentTime + beatInterval);
  }

  /**
   * Remove and stop a sig.
   */
  function removeSig(id) {
    const node = activeNodes.get(id);
    if (!node) return;
    try {
      node.osc.stop();
      if (node.lfo) node.lfo.stop();
    } catch (e) { /* already stopped */ }
    node.gainNode.disconnect();
    activeNodes.delete(id);
  }

  function removeAllSigs() {
    for (const id of activeNodes.keys()) removeSig(id);
  }

  // ─── BPM Control ──────────────────────────────────────────────────────────
  function setBPM(newBpm) {
    bpm = newBpm;
    beatInterval = 60 / bpm;
    // nextBeatTime stays — the scheduler will pick up new interval naturally
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────
  function distanceToVolume(dist) {
    if (dist >= MAX_DIST) return 0;
    if (dist <= FULL_DIST) return 0.6;
    // Linear falloff between FULL_DIST and MAX_DIST
    return 0.6 * (1 - (dist - FULL_DIST) / (MAX_DIST - FULL_DIST));
  }

  function emit(event, data) {
    (listeners[event] || []).forEach(fn => fn(data));
  }

  function on(event, fn) {
    if (!listeners[event]) listeners[event] = [];
    listeners[event].push(fn);
  }

  function off(event, fn) {
    if (!listeners[event]) return;
    listeners[event] = listeners[event].filter(f => f !== fn);
  }

  // ─── Deafen state mute/unmute ─────────────────────────────────────────────
  // When deafened, fade all sigs to 0. When recovered, restore by distance.
  function applyDeafenState(deaf) {
    for (const [, node] of activeNodes) {
      node.gainNode.gain.linearRampToValueAtTime(
        deaf ? 0 : 0.6,
        ctx.currentTime + 0.05
      );
    }
  }

  on('deafen', applyDeafenState);

  // ─── Public API ──────────────────────────────────────────────────────────
  return {
    init,
    checkMove,
    commitMove,
    spawnSig,
    updateSigDistance,
    removeSig,
    removeAllSigs,
    droneAttackTelegraph,
    setBPM,
    on,
    off,
    getStamina: () => stamina,
    getBPM: () => bpm,
    isDeafened: () => deafened,
    getBeatInterval: () => beatInterval,
  };
})();
