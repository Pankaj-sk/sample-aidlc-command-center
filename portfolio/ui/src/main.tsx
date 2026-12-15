// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";

// Same order the previous index.html linked them in. Equal-specificity rules
// resolve by position, so reordering these silently changes the page.
import "./styles/style.css";
import "./styles/repository.css";
import "./styles/portfolio-views.css";
import "./styles/provider-connections.css";
import "./styles/initiatives-view.css";
import "./styles/spaces-view.css";
import "./styles/intent-views.css";
import "./styles/attention-view.css";
import "./styles/delivery-view.css";
import "./styles/attribution.css";
import "./styles/usage-view.css";
import "./styles/usage-overview.css";
import "./styles/navigation-preview.css";
import "./styles/command-center-theme.css";
import "./styles/command-center-controls.css";
import "./styles/portfolio-dark.css";
import "./styles/timeline-options.css";
import "./styles/workspace-navigation.css";
import "./styles/learnings-view.css";
import "./styles/learnings-layouts.css";
import "./styles/learnings-heatmap.css";

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
