import { getApp, getApps, initializeApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from "firebase/auth";
import firebaseConfig from "./firebase-applet-config.json";

export const app =
  getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
export { onAuthStateChanged, signInWithPopup, signOut };

export type FirestoreBundle = typeof import("./firebase-firestore.js");

let firestorePromise: Promise<FirestoreBundle> | undefined;

export function loadFirestore(): Promise<FirestoreBundle> {
  if (!firestorePromise) {
    firestorePromise = import("./firebase-firestore.js").catch(
      (error: unknown) => {
        firestorePromise = undefined;
        throw error;
      },
    );
  }
  return firestorePromise;
}

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

export interface FirestoreErrorInfo {
  error: string;
  code?: string;
  operationType: OperationType;
  path: string | null;
  signedIn: boolean;
}

function redactFirestorePath(path: string | null): string | null {
  if (!path) return path;
  return path.replace(/^((?:cloudSync|users)\/)[^/]+/, "$1[redacted]");
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "").trim()
      : "";
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    ...(code ? { code } : {}),
    operationType,
    path: redactFirestorePath(path),
    signedIn: Boolean(auth.currentUser),
  };
  const serialized = JSON.stringify(errInfo);
  console.error("Firestore Error: ", serialized);
  const wrapped = new Error(serialized) as Error & { code?: string };
  if (code) wrapped.code = code;
  throw wrapped;
}
