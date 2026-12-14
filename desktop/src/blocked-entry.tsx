import React from "react";
import ReactDOM from "react-dom/client";
import BlockerPage from "./BlockerPage";
import { ErrorBoundary } from "./ErrorBoundary";
import "./bootstrap.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <BlockerPage />
    </ErrorBoundary>
  </React.StrictMode>,
);
