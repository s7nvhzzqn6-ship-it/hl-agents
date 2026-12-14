import { createRoot } from "react-dom/client";
import { App } from "@hl/client/ui";
import "@openuidev/react-ui/index.css";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("root element not found");
createRoot(root).render(<App />);
