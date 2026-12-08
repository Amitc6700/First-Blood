const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

const MAYHEM_QUEUE_ID = 2400;
const LIVE_HOST = '127.0.0.1';
const LIVE_PORT = 2999;

function normalizeName(value) {
  return String(value || '').normalize('NFKC').replace(/\s*#.*$/, '').trim().toLowerCase();
}

function parseLockfile(value) {
  const parts = String(value || '').trim().split(':');
  if (parts.length < 5) return null;
  const [processName, pid, port, password, protocol] = parts;
  if (!processName || !port || !password) return null;
  return { processName, pid: Number(pid), port: Number(port), password, protocol };
}

function firstBloodFromEvents(payload) {
  const events = payload?.Events || [];
  const firstBlood = events.find(event => event.EventName === 'FirstBlood');
  const firstKill = events.find(event => event.EventName === 'ChampionKill');
  if (!firstBlood && !firstKill) return null;
  return {
    killer: firstBlood?.Recipient || firstKill?.KillerName || 'Unknown',
    victim: firstKill?.VictimName || 'Unknown',
    timestamp: Math.round((firstBlood?.EventTime ?? firstKill?.EventTime ?? 0) * 1000)
  };
}

function pentakillsFromEvents(payload) {
  return (payload?.Events || [])
    .filter(event => event.EventName === 'Multikill' && Number(event.KillStreak) >= 5)
    .map(event => ({
      eventId: event.EventID,
      player: event.KillerName || 'Unknown',
      timestamp: Math.round(Number(event.EventTime || 0) * 1000)
    }));
}

function gameResultFromEvents(payload) {
  const gameEnd = [...(payload?.Events || [])].reverse().find(event => event.EventName === 'GameEnd');
  if (!gameEnd) return null;
  const result = String(gameEnd.Result ?? gameEnd.result ?? gameEnd.GameResult ?? '').toLowerCase();
  if (['win', 'victory'].includes(result)) return true;
  if (['lose', 'loss', 'defeat'].includes(result)) return false;
  return null;
}

function participantName(player) {
  if (validRiotId(player?.riotId)) return player.riotId;
  if (player?.riotIdGameName && player?.riotIdTagLine) return `${player.riotIdGameName}#${player.riotIdTagLine}`;
  return player?.riotIdGameName || player?.summonerName || 'Unknown';
}

function validRiotId(value) {
  const text = String(value || '').trim();
  const separator = text.lastIndexOf('#');
  return separator > 0 && separator < text.length - 1;
}

function shapeParticipants(players, activeName, blood, pentakills = [], winningTeam = null) {
  const activeKey = normalizeName(activeName);
  let anonymousCount = 0;
  return (players || []).map(player => {
    const sourceName = participantName(player);
    const hasRiotId = validRiotId(player.riotId) || Boolean(player.riotIdGameName && player.riotIdTagLine);
    const name = hasRiotId ? sourceName : `Unknown Player ${++anonymousCount}`;
    const key = normalizeName(sourceName);
    return {
      ...player,
      name,
      hasRiotId,
      champion: player.championName || player.rawChampionName?.split('_').pop() || 'Unknown',
      team: player.team || null,
      kills:Number.isFinite(Number(player.scores?.kills)) ? Number(player.scores.kills) : null,
      isLocalPlayer: key === activeKey,
      gotFirstBlood: key === normalizeName(blood?.killer),
      wasFirstDeath: key === normalizeName(blood?.victim),
      pentakills:pentakills.filter(penta => normalizeName(penta.player) === key).length,
      won:winningTeam ? player.team === winningTeam : null
    };
  });
}

function requestJson({ port, pathname, auth }) {
  return new Promise((resolve, reject) => {
    const request = https.request({
      hostname: LIVE_HOST,
      port,
      path: pathname,
      method: 'GET',
      auth,
      rejectUnauthorized: false,
      timeout: 1500
    }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          const error = new Error(`Local League API returned ${response.statusCode}`);
          error.status = response.statusCode;
          return reject(error);
        }
        try { resolve(JSON.parse(body)); }
        catch { reject(new Error('League returned malformed JSON.')); }
      });
    });
    request.on('timeout', () => request.destroy(new Error('League API timed out.')));
    request.on('error', reject);
    request.end();
  });
}

function riotIdKey(value) {
  return String(value || '').normalize('NFKC').replace(/\s*#\s*/, '#').trim().toLowerCase();
}

function augmentCatalogFromPayload(lists, definitions) {
  const current = (lists || []).find(list => list?.modeName === 'KIWI');
  const allowed = new Set((current?.augmentList || []).map(value => String(value).split('/').pop()));
  const catalog = new Map();
  for (const augment of definitions || []) {
    if (!allowed.has(augment?.augmentNameId) || !Number.isInteger(Number(augment?.id))) continue;
    catalog.set(Number(augment.id), {
      id:Number(augment.id),
      name:String(augment.nameTRA || augment.simpleNameTRA || augment.augmentNameId || `Augment ${augment.id}`),
      rarity:String(augment.rarity || 'kUnknown'),
      icon:`${Number(augment.id)}.png`
    });
  }
  return catalog;
}

function applyAugmentsToRecord(record, match, catalog) {
  if (!record || !match || Number(match.queueId) !== MAYHEM_QUEUE_ID) return false;
  const detailsByIdentity = new Map();
  const detailsByParticipantId = new Map();
  const participantsById = new Map((match.participants || []).map(player => [Number(player.participantId), player]));
  for (const identity of match.participantIdentities || []) {
    const player = identity?.player || {};
    const name = player.gameName && player.tagLine
      ? `${player.gameName}#${player.tagLine}`
      : player.summonerName;
    const stats = participantsById.get(Number(identity.participantId))?.stats;
    if (!name || !stats) continue;
    const augments = [];
    for (let order = 1; order <= 6; order += 1) {
      const id = Number(stats[`playerAugment${order}`] || 0);
      if (!id) continue;
      const details = catalog.get(id) || { id, name:`Augment ${id}`, rarity:'kUnknown', icon:`${id}.png` };
      augments.push({ ...details, order });
    }
    const entry = {
      augments,
      won:typeof stats.win === 'boolean' ? stats.win : null,
      kills:stats.kills != null && Number.isFinite(Number(stats.kills)) ? Number(stats.kills) : null
    };
    detailsByIdentity.set(riotIdKey(name), entry);
    detailsByParticipantId.set(Number(identity.participantId), entry);
  }

  let matched = 0;
  let changed = false;
  for (const participant of record.participants || []) {
    const details = detailsByParticipantId.get(Number(participant.participantId)) || detailsByIdentity.get(riotIdKey(participant.name));
    if (!details) continue;
    matched += 1;
    if (!record.augmentData?.playerCount || details.augments.length > (participant.augments?.length || 0)) {
      participant.augments = details.augments;
      changed = true;
    }
    if (typeof participant.won !== 'boolean' && typeof details.won === 'boolean') {
      participant.won = details.won;
      changed = true;
    }
    if (details.kills != null && (participant.kills == null || details.kills > Number(participant.kills))) {
      participant.kills = details.kills;
      changed = true;
    }
  }
  if (!matched) return false;

  if (!record.winningTeam) {
    const winner = (record.participants || []).find(participant => participant.won === true && participant.team);
    if (winner) {
      record.winningTeam = winner.team;
      changed = true;
    }
  }
  if (record.winningTeam) {
    for (const participant of record.participants || []) {
      if (typeof participant.won !== 'boolean' && participant.team) {
        participant.won = participant.team === record.winningTeam;
        changed = true;
      }
    }
  }
  if (typeof record.win !== 'boolean') {
    const localKey = riotIdKey(record.player);
    const local = (record.participants || []).find(participant => participant.isLocalPlayer || (localKey && riotIdKey(participant.name) === localKey));
    if (typeof local?.won === 'boolean') {
      record.win = local.won;
      changed = true;
    }
  }

  if (!record.augmentData?.playerCount) {
    record.schemaVersion = Math.max(Number(record.schemaVersion || 0), 3);
    record.augmentData = {
      capturedAt:Date.now(),
      gameVersion:match.gameVersion || null,
      playerCount:matched,
      source:'League client match history'
    };
    changed = true;
  }
  return changed;
}

async function readAugmentCatalog(lockfile) {
  const auth = `riot:${lockfile.password}`;
  const [lists, definitions] = await Promise.all([
    requestJson({ port:lockfile.port, pathname:'/lol-game-data/assets/v1/augment-lists.json', auth }),
    requestJson({ port:lockfile.port, pathname:'/lol-game-data/assets/v1/cherry-augments.json', auth })
  ]);
  return augmentCatalogFromPayload(lists, definitions);
}

function candidateLockfiles() {
  const candidates = [];
  if (process.env.LEAGUE_INSTALL_PATH) candidates.push(path.join(process.env.LEAGUE_INSTALL_PATH, 'lockfile'));
  candidates.push(
    'C:\\Riot Games\\League of Legends\\lockfile',
    'C:\\Program Files\\Riot Games\\League of Legends\\lockfile',
    'D:\\Riot Games\\League of Legends\\lockfile'
  );
  return [...new Set(candidates)];
}

function findLockfile() {
  for (const file of candidateLockfiles()) {
    try {
      const parsed = parseLockfile(fs.readFileSync(file, 'utf8'));
      if (parsed) return { file, ...parsed };
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return null;
}

function readRecords(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    console.error('Could not read local match records:', error.message);
    return [];
  }
}

function createCollector({ dataFile, intervalMs = 2000 } = {}) {
  const file = dataFile || path.join(__dirname, 'data', 'matches.json');
  let records = readRecords(file);
  let timer;
  let polling = false;
  let augmentCatalog;
  let augmentCatalogRetryAt = 0;
  const augmentRetryAt = new Map();
  let status = { state: 'starting', message: 'Looking for the League client…', queueId: null, lastChecked: null };

  function save(record) {
    const existing = records.findIndex(item => item.id === record.id);
    if (existing >= 0) {
      const previous = records[existing];
      const previousPlayers = new Map((previous.participants || []).map(player => [riotIdKey(player.name), player]));
      if (!record.augmentData && previous.augmentData) {
        for (const participant of record.participants || []) {
          const augments = previousPlayers.get(riotIdKey(participant.name))?.augments;
          if (augments?.length) participant.augments = augments;
        }
        record.augmentData = previous.augmentData;
        record.schemaVersion = Math.max(Number(record.schemaVersion || 0), Number(previous.schemaVersion || 0));
      }
      if (typeof record.win !== 'boolean' && typeof previous.win === 'boolean') record.win = previous.win;
      if (!record.winningTeam && previous.winningTeam) record.winningTeam = previous.winningTeam;
      for (const participant of record.participants || []) {
        const previousPlayer = previousPlayers.get(riotIdKey(participant.name));
        if (typeof participant.won !== 'boolean' && typeof previousPlayer?.won === 'boolean') participant.won = previousPlayer.won;
      }
      records[existing] = record;
    }
    else records.unshift(record);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(records, null, 2));
    fs.renameSync(temporary, file);
  }

  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const lockfile = findLockfile();
      if (!lockfile) {
        status = { state:'client-offline', message:'Open the League client to enable recording.', queueId:null, lastChecked:Date.now() };
        return;
      }

      let session;
      try {
        session = await requestJson({
          port: lockfile.port,
          pathname: '/lol-gameflow/v1/session',
          auth: `riot:${lockfile.password}`
        });
      } catch (error) {
        status = { state:'waiting', message:'League detected. Waiting for a game…', queueId:null, lastChecked:Date.now() };
        return;
      }

      const queueId = Number(session?.gameData?.queue?.id ?? session?.gameData?.queueId ?? session?.queueId ?? 0);
      if (queueId !== MAYHEM_QUEUE_ID) {
        const message = session?.phase === 'InProgress'
          ? `Current game is queue ${queueId || 'unknown'}, not ARAM: Mayhem.`
          : 'League detected. Waiting for an ARAM: Mayhem game…';
        status = { state:'waiting', message, queueId:queueId || null, lastChecked:Date.now() };
        return;
      }

      status = { state:'recording', message:'Recording this ARAM: Mayhem match.', queueId, lastChecked:Date.now() };
      const allGameData = await requestJson({ port:LIVE_PORT, pathname:'/liveclientdata/allgamedata' });
      const events = allGameData.events || { Events:[] };
      const players = allGameData.allPlayers || [];
      const gameStats = allGameData.gameData || {};
      const activeName = allGameData.activePlayer?.riotId
        || allGameData.activePlayer?.riotIdGameName
        || allGameData.activePlayer?.summonerName
        || 'Unknown';
      const blood = firstBloodFromEvents(events);
      if (!blood) return;
      const pentakills = pentakillsFromEvents(events);

      const active = String(activeName || 'Unknown');
      const activeKey = normalizeName(active);
      const localPlayer = (players || []).find(player => [player.riotId, player.riotIdGameName, player.summonerName].some(name => normalizeName(name) === activeKey));
      const localWin = gameResultFromEvents(events);
      const teams = [...new Set((players || []).map(player => player.team).filter(Boolean))];
      const winningTeam = localWin == null
        ? null
        : localWin
          ? localPlayer?.team || null
          : teams.find(team => team !== localPlayer?.team) || null;
      const killer = (players || []).find(player => [player.riotId, player.riotIdGameName, player.summonerName].some(name => normalizeName(name) === normalizeName(blood.killer)));
      const victim = (players || []).find(player => [player.riotId, player.riotIdGameName, player.summonerName].some(name => normalizeName(name) === normalizeName(blood.victim)));
      const gameId = String(session?.gameData?.gameId || session?.gameData?.id || `${Date.now()}-${activeKey}`);
      const participants = shapeParticipants(players, active, blood, pentakills, winningTeam);
      save({
        schemaVersion:2,
        id: gameId,
        queueId,
        mode: 'ARAM: Mayhem',
        createdAt: Date.now() - Math.round(Number(gameStats?.gameTime || 0) * 1000),
        player: localPlayer?.riotId || localPlayer?.riotIdGameName || active,
        champion: localPlayer?.championName || localPlayer?.rawChampionName?.split('_').pop() || 'Unknown',
        wasFirstBlood: normalizeName(blood.killer) === activeKey,
        wasFirstDeath: normalizeName(blood.victim) === activeKey,
        win:localWin,
        winningTeam,
        participants,
        pentakills,
        liveData:{
          capturedAt:Date.now(),
          gameTime:Number(gameStats?.gameTime || 0),
          snapshot:allGameData
        },
        firstBlood: {
          timestamp: blood.timestamp,
          killer: { name:blood.killer, champion:killer?.championName || null },
          victim: { name:blood.victim, champion:victim?.championName || null }
        }
      });
      status = { state:'captured', message:`First blood recorded: ${blood.killer} → ${blood.victim}`, queueId, lastChecked:Date.now() };
    } catch (error) {
      // Port 2999 appears only after the game process starts and disappears at game end.
      status = { state:'connecting', message:'Mayhem detected. Waiting for the in-game data feed…', queueId:MAYHEM_QUEUE_ID, lastChecked:Date.now() };
    } finally {
      polling = false;
    }
  }

  async function enrichAugments({ limit = 8 } = {}) {
    const lockfile = findLockfile();
    if (!lockfile) return 0;
    if (!augmentCatalog) {
      if (augmentCatalogRetryAt > Date.now()) return 0;
      try { augmentCatalog = await readAugmentCatalog(lockfile); }
      catch { augmentCatalogRetryAt = Date.now() + 10 * 60 * 1000; return 0; }
    }
    let enriched = 0;
    let attempted = 0;
    for (const record of records) {
      if (attempted >= limit) break;
      const recordId = String(record.id || '');
      const needsAugments = !record.augmentData?.playerCount;
      const needsOutcome = typeof record.win !== 'boolean' || (record.participants || []).some(participant => typeof participant.won !== 'boolean');
      if ((!needsAugments && !needsOutcome) || Number(augmentRetryAt.get(recordId) || 0) > Date.now()) continue;
      attempted += 1;
      try {
        const match = await requestJson({
          port:lockfile.port,
          pathname:`/lol-match-history/v1/games/${encodeURIComponent(recordId)}`,
          auth:`riot:${lockfile.password}`
        });
        if (applyAugmentsToRecord(record, match, augmentCatalog)) {
          save(record);
          enriched += 1;
        } else {
          augmentRetryAt.set(recordId, Date.now() + 10 * 60 * 1000);
        }
      } catch (error) {
        // Newly completed games can take a moment to enter local match history.
        augmentRetryAt.set(recordId, Date.now() + (error.status === 404 ? 60 * 1000 : 10 * 60 * 1000));
      }
    }
    return enriched;
  }

  return {
    start() { if (!timer) { poll(); timer = setInterval(poll, intervalMs); } },
    stop() { if (timer) clearInterval(timer); timer = null; },
    getStatus() { return { ...status, recordCount:records.length, lockfilePaths:candidateLockfiles() }; },
    getRecords() { return [...records]; },
    enrichAugments,
    poll
  };
}

module.exports = { applyAugmentsToRecord, augmentCatalogFromPayload, createCollector, firstBloodFromEvents, pentakillsFromEvents, gameResultFromEvents, normalizeName, parseLockfile, shapeParticipants, participantName, riotIdKey, validRiotId, MAYHEM_QUEUE_ID };
