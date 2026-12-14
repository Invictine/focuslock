import React from "react";
import ReactDOM from "react-dom/client";
import BrowserRepairPage from "./BrowserRepairPage";
import { ErrorBoundary } from "./ErrorBoundary";
import "./bootstrap.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <BrowserRepairPage />
    </ErrorBoundary>
  </React.StrictMode>,
);
