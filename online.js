import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import { getDatabase, ref, get, onValue, onDisconnect, runTransaction, update, remove } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';

const statusBox = document.getElementById('status');
const mobileStatusBox = document.getElementById('mstatus');
const TIME_CONTROLS = {
  blitz: { label: 'Blitz', base: 180, increment: 2, rating: 1200 },
  rapid: { label: 'Rapid', base: 600, increment: 0, rating: 1200 },
  classical: { label: 'Classical', base: 1800, increment: 0, rating: 1200 }
};

let app, auth, db, currentUser = null;
let initializing = null;
let searching = false;
let activeMatchId = null;
let activeTimeControl = 'blitz';
let matchUnsubscribe = null;
let queueUnsubscribe = null;
let publishing = false;
let busy = false;
let currentProfile = null;
let matchData = null;
let ratingHandled = false;

function status(message) {
  if (statusBox) { statusBox.className = 'status'; statusBox.textContent = message; }
  if (mobileStatusBox) { mobileStatusBox.className = 'mstatus'; mobileStatusBox.textContent = message; }
}
function cleanProfile(user, saved = {}) {
  return {
    uid: user.uid,
    name: saved.username || saved.name || user.displayName || user.email || 'Player',
    username: saved.username || saved.name || user.displayName || user.email || 'Player',
    bio: typeof saved.bio === 'string' ? saved.bio : '',
    photoURL: saved.photoURL || user.photoURL || '',
    ratings: {
      blitz: Number(saved.ratings?.blitz) || 1200,
      rapid: Number(saved.ratings?.rapid) || 1200,
      classical: Number(saved.ratings?.classical) || 1200
    },
    games: Number(saved.games) || 0,
    wins: Number(saved.wins) || 0,
    losses: Number(saved.losses) || 0,
    draws: Number(saved.draws) || 0
  };
}
function initialState(control) {
  const board = Array(64).fill(0);
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    if ((r + c) % 2) { if (r < 3) board[r * 8 + c] = -1; else if (r > 4) board[r * 8 + c] = 1; }
  }
  const tc = TIME_CONTROLS[control];
  return {
    board, turn: 1, moveList: [], lastMove: [], noProg: 0,
    over: false, result: '', winnerSide: 0,
    clocks: { '1': tc.base * 1000, '-1': tc.base * 1000 },
    clockMs: tc.base * 1000, incrementMs: tc.increment * 1000,
    revision: 0, updatedBy: ''
  };
}
async function initialize() {
  if (db) return;
  if (initializing) return initializing;
  initializing = (async () => {
    const response = await fetch('/api/firebase-config', { cache: 'no-store' });
    if (!response.ok) throw new Error(`Firebase config endpoint returned HTTP ${response.status}`);
    const config = await response.json();
    if (!config.apiKey || !config.databaseURL || !config.projectId) throw new Error('Firebase configuration is incomplete.');
    app = initializeApp(config);
    auth = getAuth(app);
    db = getDatabase(app);
    onAuthStateChanged(auth, async user => {
      currentUser = user;
      if (!user) { currentProfile = null; window.checkersAccountChanged?.(null, null); return; }
      try {
        const snapshot = await get(ref(db, `profiles/${user.uid}`));
        currentProfile = cleanProfile(user, snapshot.val() || {});
        window.checkersBridge?.updateProfiles({ me: currentProfile, timeControl: activeTimeControl });
        window.checkersAccountChanged?.(user, currentProfile);
      } catch (error) { console.error('Could not load player profile:', error); window.checkersAccountChanged?.(user, null); }
    });
  })();
  try { await initializing; } finally { initializing = null; }
}
async function signIn() {
  await initialize();
  if (auth.currentUser) { currentUser = auth.currentUser; }
  else {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    currentUser = (await signInWithPopup(auth, provider)).user;
  }
  const userRef = ref(db, `profiles/${currentUser.uid}`);
  const snapshot = await get(userRef);
  currentProfile = cleanProfile(currentUser, snapshot.val() || {});
  await update(userRef, {
    uid: currentProfile.uid,
    username: currentProfile.username,
    name: currentProfile.name,
    bio: currentProfile.bio,
    photoURL: currentProfile.photoURL,
    ratings: currentProfile.ratings
  });
  window.checkersBridge.updateProfiles({ me: currentProfile, opponent: null, timeControl: activeTimeControl });
  window.checkersAccountChanged?.(currentUser, currentProfile);
  return currentUser;
}
async function updateMyProfile({ username, bio, photoURL, resetPhoto = false }) {
  await initialize();
  if (!auth.currentUser) throw new Error('Sign in before editing your profile.');
  const cleanName = String(username || '').trim().replace(/\s+/g, ' ');
  const cleanBio = String(bio || '').trim();
  if (cleanName.length < 2 || cleanName.length > 24) throw new Error('Username must be between 2 and 24 characters.');
  if (!/^[\p{L}\p{N}_ .-]+$/u.test(cleanName)) throw new Error('Username can use letters, numbers, spaces, dots, hyphens and underscores.');
  if (cleanBio.length > 160) throw new Error('Bio must be 160 characters or fewer.');
  let nextPhoto = currentProfile?.photoURL || auth.currentUser.photoURL || '';
  if (resetPhoto) nextPhoto = auth.currentUser.photoURL || '';
  else if (typeof photoURL === 'string' && photoURL) {
    if (!photoURL.startsWith('data:image/jpeg;base64,') && !/^https:\/\//i.test(photoURL)) throw new Error('Profile picture must be an image or a secure image URL.');
    if (photoURL.length > 350000) throw new Error('That profile picture is too large. Choose a smaller image.');
    nextPhoto = photoURL;
  }
  currentProfile = {
    ...(currentProfile || cleanProfile(auth.currentUser)),
    uid: auth.currentUser.uid,
    name: cleanName,
    username: cleanName,
    bio: cleanBio,
    photoURL: nextPhoto
  };
  await update(ref(db, `profiles/${auth.currentUser.uid}`), {
    uid: currentProfile.uid,
    username: cleanName,
    name: cleanName,
    bio: cleanBio,
    photoURL: nextPhoto
  });
  if (activeMatchId && matchData?.players) {
    const side = matchData.players.light === auth.currentUser.uid ? 'light' : 'dark';
    await update(ref(db, `matchmaking/matches/${activeMatchId}/profiles/${side}`), {
      uid: currentProfile.uid, name: cleanName, bio: cleanBio, photoURL: nextPhoto,
      games: currentProfile.games, wins: currentProfile.wins, losses: currentProfile.losses, draws: currentProfile.draws, ratings: currentProfile.ratings
    });
  }
  if (searching) {
    await update(ref(db, `matchmaking/waiting/${activeTimeControl}/${auth.currentUser.uid}`), {
      name: cleanName, photoURL: nextPhoto, bio: cleanBio, ratings: currentProfile.ratings, stats: { games: currentProfile.games, wins: currentProfile.wins, losses: currentProfile.losses, draws: currentProfile.draws }
    });
  }
  window.checkersBridge?.updateProfiles({ me: currentProfile });
  window.checkersAccountChanged?.(auth.currentUser, currentProfile);
  return currentProfile;
}

function stopListeners() {
  if (matchUnsubscribe) matchUnsubscribe();
  if (queueUnsubscribe) queueUnsubscribe();
  matchUnsubscribe = queueUnsubscribe = null;
}
async function cancelQueue() {
  if (currentUser && db) {
    const waitingRef = ref(db, `matchmaking/waiting/${activeTimeControl}/${currentUser.uid}`);
    await remove(waitingRef);
    await onDisconnect(waitingRef).cancel();
  }
  searching = false;
  stopListeners();
  status('Matchmaking cancelled.');
}
function expectedScore(a, b) { return 1 / (1 + Math.pow(10, (b - a) / 400)); }
async function applyRatingResult(matchId, match, state) {
  if (ratingHandled || !state?.over || !currentUser || !match?.players) return;
  ratingHandled = true;
  const claimRef = ref(db, `matchmaking/matches/${matchId}/ratingApplied`);
  const claim = await runTransaction(claimRef, value => value ? value : {
    by: currentUser.uid,
    at: Date.now(),
    timeControl: match.timeControl,
    winnerSide: Number(state.winnerSide) || 0
  }, { applyLocally: false });
  if (!claim.committed || claim.snapshot.val()?.by !== currentUser.uid) return;

  const lightUid = match.players.light;
  const darkUid = match.players.dark;
  const control = match.timeControl || activeTimeControl;
  const lightRating = Number(match.ratings?.light) || 1200;
  const darkRating = Number(match.ratings?.dark) || 1200;
  const winner = Number(state.winnerSide) || 0;
  const scoreLight = winner === 0 ? 0.5 : winner === 1 ? 1 : 0;
  const k = 32;
  const nextLight = Math.round(lightRating + k * (scoreLight - expectedScore(lightRating, darkRating)));
  const nextDark = Math.round(darkRating + k * ((1 - scoreLight) - expectedScore(darkRating, lightRating)));
  const updates = {};
  updates[`profiles/${lightUid}/ratings/${control}`] = nextLight;
  updates[`profiles/${darkUid}/ratings/${control}`] = nextDark;
  updates[`profiles/${lightUid}/games`] = (Number(match.stats?.light?.games) || 0) + 1;
  updates[`profiles/${darkUid}/games`] = (Number(match.stats?.dark?.games) || 0) + 1;
  if (winner === 0) {
    updates[`profiles/${lightUid}/draws`] = (Number(match.stats?.light?.draws) || 0) + 1;
    updates[`profiles/${darkUid}/draws`] = (Number(match.stats?.dark?.draws) || 0) + 1;
  } else {
    const winUid = winner === 1 ? lightUid : darkUid;
    const loseUid = winner === 1 ? darkUid : lightUid;
    updates[`profiles/${winUid}/wins`] = (Number(match.stats?.[winner === 1 ? 'light' : 'dark']?.wins) || 0) + 1;
    updates[`profiles/${loseUid}/losses`] = (Number(match.stats?.[winner === 1 ? 'dark' : 'light']?.losses) || 0) + 1;
  }
  await update(ref(db), updates);
  const myRating = currentUser.uid === lightUid ? nextLight : nextDark;
  const oppRating = currentUser.uid === lightUid ? nextDark : nextLight;
  currentProfile.ratings[control] = myRating;
  window.checkersBridge.updateRatings({ me: myRating, opponent: oppRating, timeControl: control });
  status(`Game rated: ${myRating} (${myRating >= (currentUser.uid === lightUid ? lightRating : darkRating) ? '+' : ''}${myRating - (currentUser.uid === lightUid ? lightRating : darkRating)}).`);
}
async function startMatch(matchId, match) {
  if (!currentUser || activeMatchId === matchId) return;
  const players = match.players || {};
  const side = players.light === currentUser.uid ? 1 : players.dark === currentUser.uid ? -1 : 0;
  if (!side) return;
  searching = false;
  activeMatchId = matchId;
  matchData = match;
  ratingHandled = false;
  stopListeners();
  const opponentProfile = side === 1 ? match.profiles?.dark : match.profiles?.light;
  const myRating = Number(match.ratings?.[side === 1 ? 'light' : 'dark']) || 1200;
  const opponentRating = Number(match.ratings?.[side === 1 ? 'dark' : 'light']) || 1200;
  window.checkersBridge.beginOnline({
    matchId, side,
    opponent: opponentProfile?.name || 'Opponent',
    me: currentProfile,
    opponentProfile,
    timeControl: match.timeControl,
    myRating,
    opponentRating
  });
  status(`Matched with ${opponentProfile?.name || 'a player'} · ${TIME_CONTROLS[match.timeControl]?.label || 'Rated'} · ${opponentRating} ELO.`);
  matchUnsubscribe = onValue(ref(db, `matchmaking/matches/${matchId}`), async snapshot => {
    const value = snapshot.val();
    if (!value) return;
    matchData = value;
    const mySide = value.players?.light === currentUser.uid ? 'light' : 'dark';
    const otherSide = mySide === 'light' ? 'dark' : 'light';
    const ownMatchProfile = value.profiles?.[mySide];
    const otherMatchProfile = value.profiles?.[otherSide];
    if (ownMatchProfile && currentProfile) {
      currentProfile = { ...currentProfile, ...ownMatchProfile, ratings: currentProfile.ratings };
      window.checkersAccountChanged?.(currentUser, currentProfile);
    }
    if (otherMatchProfile) window.checkersBridge.updateProfiles({ opponent: otherMatchProfile });
    if (value.state && value.state.updatedBy !== currentUser.uid) {
      window.checkersBridge.receiveOnlineState(value.state);
    }
    if (value.state?.over) {
      try { await applyRatingResult(matchId, value, value.state); }
      catch (error) { console.error('ELO update failed:', error); status(`Game ended, but ELO update failed: ${error.message}`); }
    }
    if (value.status === 'abandoned') status('Your opponent left the match.');
  }, error => status(`Connection lost: ${error.message}`));
}
async function findOpponent(timeControl) {
  if (!TIME_CONTROLS[timeControl]) throw new Error('Unknown time control.');
  activeTimeControl = timeControl;
  const user = await signIn();
  const uid = user.uid;
  const me = cleanProfile(user, currentProfile || {});
  const myRating = me.ratings[timeControl];
  const matchId = crypto.randomUUID().replaceAll('-', '').slice(0, 20);
  searching = true;
  status(`Finding a ${TIME_CONTROLS[timeControl].label} opponent near ${myRating} ELO…`);
  const waitingRef = ref(db, `matchmaking/waiting/${timeControl}/${uid}`);
  await onDisconnect(waitingRef).remove();
  const root = ref(db, 'matchmaking');
  const result = await runTransaction(root, current => {
    const data = current || {};
    data.waiting ||= {};
    data.waiting[timeControl] ||= {};
    data.matches ||= {};
    const waiting = data.waiting[timeControl];
    const candidates = Object.entries(waiting)
      .filter(([id]) => id !== uid)
      .map(([id, p]) => ({ id, p, diff: Math.abs((Number(p.rating) || 1200) - myRating) }))
      .filter(x => x.diff <= 200)
      .sort((a, b) => a.diff - b.diff || (Number(a.p.queuedAt) - Number(b.p.queuedAt)));
    const found = candidates[0];
    if (found) {
      delete waiting[found.id];
      delete waiting[uid];
      const opponent = found.p;
      data.matches[matchId] = {
        status: 'playing',
        timeControl,
        players: { light: found.id, dark: uid },
        profiles: {
          light: { uid: found.id, name: opponent.name, bio: opponent.bio || '', photoURL: opponent.photoURL, games: opponent.stats?.games || 0, wins: opponent.stats?.wins || 0, losses: opponent.stats?.losses || 0, draws: opponent.stats?.draws || 0, ratings: opponent.ratings || { [timeControl]: Number(opponent.rating) || 1200 } },
          dark: { uid, name: me.name, bio: me.bio || '', photoURL: me.photoURL, games: me.games, wins: me.wins, losses: me.losses, draws: me.draws, ratings: me.ratings }
        },
        ratings: { light: Number(opponent.rating) || 1200, dark: myRating },
        stats: { light: opponent.stats || {}, dark: { games: me.games, wins: me.wins, losses: me.losses, draws: me.draws } },
        state: initialState(timeControl),
        createdAt: Date.now()
      };
    } else {
      waiting[uid] = {
        uid, name: me.name, bio: me.bio || '', photoURL: me.photoURL,
        rating: myRating,
        ratings: me.ratings,
        stats: { games: me.games, wins: me.wins, losses: me.losses, draws: me.draws },
        queuedAt: Date.now()
      };
    }
    return data;
  }, { applyLocally: false });
  if (!result.committed) throw new Error('Firebase could not add you to matchmaking.');
  queueUnsubscribe = onValue(root, snapshot => {
    if (!searching || !currentUser) return;
    const matches = snapshot.val()?.matches || {};
    for (const [id, match] of Object.entries(matches)) {
      if (match?.timeControl === timeControl && (match.players?.light === uid || match.players?.dark === uid)) {
        startMatch(id, match);
        break;
      }
    }
  }, error => status(`Matchmaking connection failed: ${error.message}`));
  const latest = await get(root);
  const matches = latest.val()?.matches || {};
  for (const [id, match] of Object.entries(matches)) {
    if (match?.timeControl === timeControl && (match.players?.light === uid || match.players?.dark === uid)) {
      await startMatch(id, match);
      return;
    }
  }
}
async function leaveMatch() {
  const id = activeMatchId;
  if (!id || !currentUser) return;
  activeMatchId = null;
  stopListeners();
  try { await update(ref(db, `matchmaking/matches/${id}`), { status: 'abandoned' }); }
  catch (e) { console.warn('Could not mark match abandoned:', e); }
  window.checkersBridge.endOnline();
  status('You left the online match.');
}
async function startOrLeave(timeControl = 'blitz') {
  if (busy) return;
  busy = true;
  try {
    if (activeMatchId) await leaveMatch();
    else if (searching) await cancelQueue();
    else await findOpponent(timeControl);
  } catch (error) {
    console.error('Online matchmaking error:', error);
    searching = false;
    activeMatchId = null;
    stopListeners();
    status(`Online error: ${error?.message || String(error)}`);
  } finally { busy = false; }
}
async function stopOnline() {
  if (activeMatchId) await leaveMatch();
  else if (searching) await cancelQueue();
}
async function publishOnlineState() {
  if (!activeMatchId || !currentUser || publishing) return;
  publishing = true;
  try {
    const state = window.checkersBridge.getOnlineState();
    state.updatedBy = currentUser.uid;
    await update(ref(db, `matchmaking/matches/${activeMatchId}/state`), { ...state, revision: Date.now() });
  } catch (error) {
    console.error('Could not sync move:', error);
    status(`Move sync failed: ${error.message}`);
  } finally { publishing = false; }
}
async function logout() {
  await initialize();
  if (activeMatchId || searching) await stopOnline();
  await signOut(auth);
  currentUser = null;
  currentProfile = null;
  window.checkersAccountChanged?.(null);
  status('You are signed out.');
}
window.checkersOnline = {
  publishOnlineState,
  startOrLeave,
  stopOnline,
  signIn,
  logout,
  updateMyProfile,
  getMyProfile: () => currentProfile,
  getCurrentUser: () => auth?.currentUser || currentUser
};
initialize().catch(error => {
  console.error('Online multiplayer initialization failed:', error);
  status(`Online unavailable: ${error.message}`);
});
