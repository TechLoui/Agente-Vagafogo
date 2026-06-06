import { initializeApp } from "firebase/app";
import { getAuth } from "firebase/auth";

// Config "web" do Firebase (pode ficar publica no frontend, e por design).
const firebaseConfig = {
  apiKey: "AIzaSyAu4PB1KtRkJGNGjngABUFWThn_4WMxm4k",
  authDomain: "agente-vagafogo.firebaseapp.com",
  projectId: "agente-vagafogo",
  storageBucket: "agente-vagafogo.firebasestorage.app",
  messagingSenderId: "540824083157",
  appId: "1:540824083157:web:f7ddcbd595f5749da0a05c",
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
