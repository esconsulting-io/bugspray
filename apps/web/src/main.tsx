import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { initializeDropdownScrolling } from "./dropdown-scroll-affordance";
import "@useagentflow/ui/styles.css";
import "./index.css";
import "./dropdown-scroll-affordance.css";
import "./catalog-ui/catalog.css";
import "./catalog-workflow.css";
import "./suite-catalog.css";
import "./catalog-browsing.css";
import "./red-edition.css";

const stopDropdownScrolling = initializeDropdownScrolling();
import.meta.hot?.dispose(stopDropdownScrolling);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>
);
