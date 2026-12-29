import { createRoot } from "react-dom/client";
import { AvatarApp } from "@hl/client-next";
import "../../../packages/client-next/src/ui/design/tokens.css";
import "../../../packages/client-next/src/features/avatar/avatar.css";
import "./styles.css";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(<AvatarApp />);
}
