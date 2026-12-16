import { createRoot } from "react-dom/client";
import { BrowserRouter, MemoryRouter } from "react-router-dom";
import App from "./App";
import { DEMO } from "./api";
import "./styles.css";

const Router = DEMO ? MemoryRouter : BrowserRouter; // demo runs inside a sandboxed frame: keep routes in memory
createRoot(document.getElementById("root")!).render(<Router><App /></Router>);
