
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.6.0/firebase-app.js";
import { getAuth, signInAnonymously } from "https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js";
import {
  getDatabase, ref, get, set, onValue, runTransaction, update
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-database.js";

let app, auth, db, uid;
let roomCode = null;
let mySide = null;
let active = false;
let unsubscribe = null;
let publishing = false;
let lastActor = null;

const configResponse = await fetch("/api/firebase-config", { cache: "no-store" });
if (!configResponse.ok) throw new Error("Could not load Firebase configuration.");
const firebaseConfig = await configResponse.json();

app = initializeApp(firebaseConfig);
auth = getAuth(app);
db = getDatabase(app);

const credential = await signInAnonymously(auth);
uid = credential.user.uid;

const roomRef = code => ref(db, `rooms/${code}`);

function randomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function gameSnapshot() {
  const state = window.checkersBridge.getState();
  return {
    board: state.board,
    turn: state.turn,
    moveList: state.moveList,
    lastMove: state.lastMove,
    noProg: state.noProg,
    over: state.over,
    result: state.result,
    clocks: state.clocks,
    clockMs: state.clockMs,
    actor: uid,
    updatedAt: Date.now()
  };
}

function status(message) {
  const el = document.getElementById("status");
  const mobile = document.getElementById("mstatus");
  if (el) {
    el.className = "status";
    el.textContent = message;
  }
  if (mobile) {
    mobile.className = "mstatus";
    mobile.textContent = message;
  }
}

function stopListener() {
  if (unsubscribe) unsubscribe();
  unsubscribe = null;
}

function listen(code) {
  stopListener();
  unsubscribe = onValue(roomRef(code), snapshot => {
    const room = snapshot.val();
    if (!room) {
      status("Room no longer exists.");
      return;
    }

    if (!room.players?.dark) {
      status(`Room ${code} created. Waiting for an opponent…`);
      return;
    }

    const game = room.game;
    if (!game) return;

    if (game.actor === uid) return;

    lastActor = game.actor;
    window.checkersBridge.applyRemote(game, mySide);
  });
}

async function createRoom() {
  const state = window.checkersBridge.getState();
  const code = randomCode();

  const initialGame = {
    board: state.board,
    turn: 1,
    moveList: [],
    lastMove: [],
    noProg: 0,
    over: false,
    result: "",
    clocks: { "1": 0, "-1": 0 },
    clockMs: 0,
    actor: uid,
    updatedAt: Date.now()
  };

  await set(roomRef(code), {
    players: { light: uid, dark: null },
    game: initialGame,
    createdAt: Date.now()
  });

  roomCode = code;
  mySide = 1;
  active = true;
  lastActor = uid;

  window.checkersBridge.startOnline(1, initialGame);
  listen(code);
  status(`Room ${code} created. Share the code with your opponent.`);
  alert(`Room created!\n\nCode: ${code}\n\nShare this code with your opponent.`);
}

async function joinRoom() {
  const code = prompt("Enter the 6-character room code:");
  if (!code) return;

  const normalized = code.trim().toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{6}$/.test(normalized)) {
    alert("That room code doesn't look valid.");
    return;
  }

  const result = await runTransaction(roomRef(normalized), room => {
    if (!room || !room.players || room.players.dark) return;
    room.players.dark = uid;
    return room;
  });

  if (!result.committed) {
    alert("That room doesn't exist or already has two players.");
    return;
  }

  const room = result.snapshot.val();
  roomCode = normalized;
  mySide = -1;
  active = true;
  lastActor = room.game?.actor || null;

  window.checkersBridge.startOnline(-1, room.game);
  listen(normalized);
  status(`Joined room ${normalized}. You are playing Dark.`);
}

async function publish() {
  if (!active || !roomCode || publishing) return;

  publishing = true;
  try {
    await update(roomRef(roomCode), {
      game: gameSnapshot()
    });
  } catch (error) {
    console.error(error);
    status("Could not sync your move. Check your connection.");
  } finally {
    publishing = false;
  }
}

async function leave() {
  stopListener();
  if (active && roomCode) {
    try {
      const snapshot = await get(roomRef(roomCode));
      const room = snapshot.val();
      if (room?.players) {
        if (room.players.light === uid) {
          await set(roomRef(roomCode), null);
        } else if (room.players.dark === uid) {
          await update(roomRef(roomCode), { "players/dark": null });
        }
      }
    } catch (error) {
      console.warn("Could not clean up room:", error);
    }
  }

  roomCode = null;
  mySide = null;
  active = false;
  lastActor = null;
}

function isMyTurn() {
  const state = window.checkersBridge.getState();
  return active && state.turn === mySide;
}

async function open() {
  if (active) {
    const choice = confirm(`You're in room ${roomCode}.\n\nOK: copy room code\nCancel: leave room`);
    if (choice) {
      try {
        await navigator.clipboard.writeText(roomCode);
        alert("Room code copied: " + roomCode);
      } catch {
        prompt("Copy this room code:", roomCode);
      }
    } else {
      await leave();
      window.checkersBridge.resetLocal();
    }
    return;
  }

  const choice = confirm("Create a new room?\n\nOK: Create room\nCancel: Join room");
  try {
    if (choice) await createRoom();
    else await joinRoom();
  } catch (error) {
    console.error(error);
    alert("Online mode failed: " + (error.message || error));
  }
}

window.checkersOnline = {
  get active() { return active; },
  open,
  leave,
  publish,
  isMyTurn
};
