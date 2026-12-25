import capture from "./powershell/capture.ps1";
import inputTemplate from "./powershell/input.ps1";
import workerTemplate from "./powershell/worker.ps1";
import humanInput from "./powershell/human-input.cs";
import observe from "./powershell/observe.ps1";
import guard from "./powershell/guard.ps1";

const HUMAN_INPUT_MARKER = "/*__HUMAN_INPUT_CS__*/";

export const CAPTURE_PS1 = capture;
export const INPUT_PS1 = inputTemplate.replace(HUMAN_INPUT_MARKER, humanInput);
export const WIN_WORKER_PS1 = workerTemplate.replace(HUMAN_INPUT_MARKER, humanInput);
export const OBSERVE_PS1 = observe;
export const GUARD_PS1 = guard;
