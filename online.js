
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';

import {
  getDatabase,
  ref,
  get,
  onValue,
  onDisconnect,
  runTransaction,
  update,
  remove
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';

const statusBox = document.getElementById('status');
const mobileStatusBox = document.getElementById('mstatus');

let auth;
let db;
let currentUser = null;
let initializing = null;
let searching = false;
let activeMatchId = null;
let matchUnsubscribe = null;
let queueUnsubscribe = null;
let publishing = false;
let searchStartedAt = 0;
let busy = false;

function status(message) {
  if (statusBox) {
    statusBox.className = 'status';
    statusBox.textContent = message;
  }

  if (mobileStatusBox) {
    mobileStatusBox.className = 'mstatus';
    mobileStatusBox.textContent = message;
  }
}

function profile(user) {
  return {
    uid: user.uid,
    name: user.displayName || user.email || 'Player',
    photoURL: user.photoURL || ''
  };
}

function initialState() {
  const board = Array(64).fill(0);

  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      if ((r + c) % 2) {
        if (r < 3) board[r * 8 + c] = -1;
        else if (r > 4) board[r * 8 + c] = 1;
      }
    }
  }

  return {
    board,
    turn: 1,
    moveList: [],
    lastMove: [],
    noProg: 0,
    over: false,
    result: '',
    revision: 0,
    updatedBy: ''
  };
}

async function initialize() {
  if (db) return;
  if (initializing) return initializing;

  initializing = (async () => {
    const response = await fetch('/api/firebase-config', {
      cache: 'no-store'
    });

    if (!response.ok) {
      throw new Error(
        `Firebase config endpoint returned HTTP ${response.status}`
      );
    }

    const config = await response.json();

    if (!config.apiKey || !config.databaseURL || !config.projectId) {
      throw new Error('Firebase configuration is incomplete.');
    }

    const app = initializeApp(config);

    auth = getAuth(app);
    db = getDatabase(app);

    onAuthStateChanged(auth, user => {
      currentUser = user;
    });
  })();

  try {
    await initializing;
  } finally {
    initializing = null;
  }
}

async function signIn() {
  await initialize();

  if (auth.currentUser) {
    currentUser = auth.currentUser;
    return currentUser;
  }

  const provider = new GoogleAuthProvider();

  provider.setCustomParameters({
    prompt: 'select_account'
  });

  const result = await signInWithPopup(auth, provider);

  currentUser = result.user;

  return currentUser;
}

function stopListeners() {
  if (matchUnsubscribe) matchUnsubscribe();
  if (queueUnsubscribe) queueUnsubscribe();

  matchUnsubscribe = null;
  queueUnsubscribe = null;
}

async function cancelQueue() {
  if (currentUser && db) {
    const waitingRef = ref(
      db,
      `matchmaking/waiting/${currentUser.uid}`
    );

    await remove(waitingRef);
    await onDisconnect(waitingRef).cancel();
  }

  searching = false;
  stopListeners();

  status('Matchmaking cancelled.');
}

async function startMatch(matchId, match) {
  if (!currentUser || activeMatchId === matchId) return;

  const players = match.players || {};

  const side =
    players.light === currentUser.uid ? 1 :
    players.dark === currentUser.uid ? -1 :
    0;

  if (!side) return;

  searching = false;
  activeMatchId = matchId;

  stopListeners();

  const opponentProfile =
    side === 1
      ? match.profiles?.dark
      : match.profiles?.light;

  const opponent = opponentProfile?.name || 'Opponent';

  window.checkersBridge.beginOnline({
    matchId,
    side,
    opponent
  });

  status(
    `Matched with ${opponent}. You play ${
      side === 1 ? 'Light' : 'Dark'
    }.`
  );

  matchUnsubscribe = onValue(
    ref(db, `matchmaking/matches/${matchId}`),
    snapshot => {
      const value = snapshot.val();

      if (!value) return;

      if (
        value.state &&
        value.state.updatedBy !== currentUser.uid
      ) {
        window.checkersBridge.receiveOnlineState(value.state);
      }

      if (value.status === 'abandoned') {
        status('Your opponent left the match.');
      }
    },
    error => {
      status(`Connection lost: ${error.message}`);
    }
  );
}

async function findOpponent() {
  const user = await signIn();

  const uid = user.uid;
  const me = profile(user);

  const matchId = crypto.randomUUID()
    .replaceAll('-', '')
    .slice(0, 20);

  searchStartedAt = Date.now();
  searching = true;

  status('Finding an opponent…');

  await onDisconnect(
    ref(db, `matchmaking/waiting/${uid}`)
  ).remove();

  const root = ref(db, 'matchmaking');

  const result = await runTransaction(
    root,
    current => {
      const data = current || {};

      data.waiting ||= {};
      data.matches ||= {};

      const opponentUid = Object.keys(data.waiting).find(
        id => id !== uid
      );

      if (opponentUid) {
        const opponent = data.waiting[opponentUid];

        delete data.waiting[opponentUid];
        delete data.waiting[uid];

        data.matches[matchId] = {
          status: 'playing',

          players: {
            light: opponentUid,
            dark: uid
          },

          profiles: {
            light: opponent,
            dark: me
          },

          state: initialState(),
          createdAt: Date.now()
        };
      } else {
        data.waiting[uid] = {
          ...me,
          queuedAt: Date.now()
        };
      }

      return data;
    },
    {
      applyLocally: false
    }
  );

  if (!result.committed) {
    throw new Error(
      'Firebase could not add you to matchmaking.'
    );
  }

  queueUnsubscribe = onValue(
    root,
    snapshot => {
      if (!searching || !currentUser) return;

      const matches =
        snapshot.val()?.matches || {};

      for (const [id, match] of Object.entries(matches)) {
        if (
          match?.createdAt >= searchStartedAt &&
          (
            match.players?.light === uid ||
            match.players?.dark === uid
          )
        ) {
          startMatch(id, match);
          break;
        }
      }
    },
    error => {
      status(`Matchmaking connection failed: ${error.message}`);
    }
  );

  const latest = await get(root);
  const matches = latest.val()?.matches || {};

  for (const [id, match] of Object.entries(matches)) {
    if (
      match?.createdAt >= searchStartedAt &&
      (
        match.players?.light === uid ||
        match.players?.dark === uid
      )
    ) {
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

  try {
    await update(
      ref(db, `matchmaking/matches/${id}`),
      {
        status: 'abandoned'
      }
    );
  } catch (error) {
    console.warn('Could not update match:', error);
  }

  window.checkersBridge.endOnline();

  status('You left the online match.');
}

async function startOrLeave() {
  if (busy) return;

  busy = true;

  try {
    if (activeMatchId) {
      await leaveMatch();
    } else if (searching) {
      await cancelQueue();
    } else {
      status('Connecting to online play…');
      await findOpponent();
    }
  } catch (error) {
    console.error('Online matchmaking error:', error);

    searching = false;
    activeMatchId = null;

    stopListeners();

    status(
      `Online error: ${error?.message || String(error)}`
    );
  } finally {
    busy = false;
  }
}

async function stopOnline() {
  if (activeMatchId) {
    await leaveMatch();
  } else if (searching) {
    await cancelQueue();
  }
}

async function publishOnlineState() {
  if (
    !activeMatchId ||
    !currentUser ||
    publishing
  ) {
    return;
  }

  publishing = true;

  try {
    const state = window.checkersBridge.getOnlineState();

    state.updatedBy = currentUser.uid;

    await update(
      ref(
        db,
        `matchmaking/matches/${activeMatchId}/state`
      ),
      {
        ...state,
        revision: Date.now()
      }
    );
  } catch (error) {
    console.error('Could not sync move:', error);

    status(`Move sync failed: ${error.message}`);
  } finally {
    publishing = false;
  }
}

window.checkersOnline = {
  publishOnlineState,
  startOrLeave,
  stopOnline
};

initialize().catch(error => {
  console.error(
    'Online multiplayer initialization failed:',
    error
  );

  status(`Online unavailable: ${error.message}`);
});
