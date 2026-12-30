import {
  doc,
  getDoc,
  getFirestore,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
} from "firebase/firestore";
import { app } from "./firebase.js";
import firebaseConfig from "./firebase-applet-config.json";

export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export { doc, getDoc, onSnapshot, serverTimestamp, setDoc, updateDoc };
