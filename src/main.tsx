import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { ThemeProvider } from "./context/ThemeContext";
import { routerBasename } from "./routes";
import { registerAndroidBackHandler } from "./native/android";
import "./styles/app.css";

registerAndroidBackHandler();

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The Cadux app mount point is missing.");

createRoot(rootElement).render(
  <StrictMode>
    <ThemeProvider>
      <BrowserRouter basename={routerBasename()}>
        <App />
      </BrowserRouter>
    </ThemeProvider>
  </StrictMode>,
);
