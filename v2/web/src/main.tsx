import { render } from "preact";
import { installClientErrorReporter } from "./api";
import { App } from "./App";
import "./styles.css";

installClientErrorReporter();

const root = document.getElementById("app");
if (root) {
  render(<App />, root);
}
