import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import "./shared/styles/global.css";
import "./shared/styles/components.css";
import "./app/layout/layout.css";
import "./features/seating/dashboard.css";
import "./features/studentWork/studentWork.css";
import "./features/helpRequests/helpRequests.css";
import "./features/activityLogs/activityLogs.css";
import "./features/lectureAnalysis/lectureAnalysis.css";
import "./shared/styles/responsive.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
