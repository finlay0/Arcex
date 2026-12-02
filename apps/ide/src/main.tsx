import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { Recover } from "./Recover.tsx";
import { PanelWindow, poppedPanel } from "./PanelWindow.tsx";
import "./ui.css";

const popped = poppedPanel();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Recover>
      {popped ? <PanelWindow tab={popped.tab} projectId={popped.projectId} /> : <App />}
    </Recover>
  </StrictMode>,
);
