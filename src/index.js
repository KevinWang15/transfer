import React, { useEffect } from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter/opsz.css";
import "@fontsource-variable/jetbrains-mono";
import "./index.scss";
import {
  createBrowserRouter,
  Navigate,
  RouterProvider,
  useParams,
} from "react-router-dom";
import HomePage from "./pages/HomePage.js";
import SessionPage from "./pages/SessionPage.js";
import FeedbackHost from "./components/FeedbackHost.js";
import FirstVisitNotice from "./components/FirstVisitNotice.js";
import { prepareStreamingDownloads } from "./services/streamingDownloads.js";
import { BASE_PATH } from "./utils/basePath.js";

function DocumentTitle({ title }) {
  const routeParams = useParams();
  const nextTitle = title(routeParams);
  useEffect(() => {
    document.title = nextTitle;
  }, [nextTitle]);
  return null;
}

const router = createBrowserRouter(
  [
    {
      path: "/",
      element: (
        <>
          <DocumentTitle title={() => "Transfer · Encrypted file transfer"} />
          <HomePage />
        </>
      ),
    },
    {
      path: "/s/:id",
      element: (
        <>
          <DocumentTitle title={(params) => `${params.id} · Transfer`} />
          <SessionPage />
        </>
      ),
    },
    { path: "*", element: <Navigate to="/" replace /> },
  ],
  { basename: BASE_PATH || "/" }
);

prepareStreamingDownloads();

const root = ReactDOM.createRoot(document.getElementById("root"));
root.render(
  <>
    <RouterProvider router={router} />
    <FeedbackHost />
    <FirstVisitNotice />
  </>
);
