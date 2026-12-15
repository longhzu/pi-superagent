import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import "./styles.css";
import "./project-form.css";
import "./evidence.css";

createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);
