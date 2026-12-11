// What the mouse does in each dataset, and what each part (epoch) of a session
// means. Used by the Sessions tab ("What the mouse does", "Parts of this session")
// and by the phase label next to the clock.

const TASKS = {
  demo: {
    title: "Synthetic data",
    text: "These sessions are made up by the website to show every feature without downloading anything. They imitate an Allen Visual Coding recording: the mouse watches stimuli and runs freely, with no task.",
  },
  visual_coding: {
    title: "Passive viewing, no task",
    text: "The mouse is head-fixed on a running wheel and watches a screen. It is not trained and gets no reward: it may run or rest as it likes. A fixed series of visual stimuli is shown to map how neurons in visual areas, thalamus and hippocampus respond.",
  },
  functional_connectivity: {
    title: "Passive viewing, no task",
    text: "Same setup as Visual Coding (head-fixed on a running wheel, no training, no reward), but with fewer kinds of stimuli repeated many more times, so that the timing between neurons can be measured precisely.",
  },
  visual_behavior: {
    title: "Image change detection",
    text: "Natural images flash on the screen (about 250 ms on, 500 ms grey) in a long sequence. Now and then the image changes to a different one; if the mouse licks soon after a change it gets a drop of water. Licking at other times is not rewarded. A few flashes are left out on purpose (omissions) to see how the brain reacts to a missing, expected image. After the task, the mouse sees receptive-field stimuli and then a passive replay of the same image sequence, without water.",
  },
  steinmetz: {
    title: "Left/right contrast discrimination with a wheel",
    text: "Gratings of different contrast appear on a screen to the left and/or right of the mouse. After a go tone, the mouse turns a wheel to bring the higher-contrast grating to the centre; correct choices give water, wrong ones a burst of white noise. When neither side shows a grating, the correct answer is to keep the wheel still. After the task, stimuli, tones and valve clicks are replayed passively.",
  },
  ibl: {
    title: "Visual decision task with a wheel (IBL)",
    text: "A single grating (Gabor patch) appears on the left or right of the screen, at contrasts from 100% down to 0%. The mouse turns a wheel to move it to the centre: correct choices give water, wrong ones a short noise and a time-out. After the first trials the side is biased in blocks (one side more likely, 80/20), so the mouse can use what it expects when the grating is hard or impossible to see. After the task, passive parts follow: a grey screen (spontaneous activity), receptive-field mapping, and a replay of gratings, tones, valve clicks and noise without reward.",
  },
  openscope: {
    title: "OpenScope experiment",
    text: "OpenScope experiments are designed by outside labs and recorded on the Allen Institute's Neuropixels pipeline. Mice are head-fixed on a running wheel and watch stimuli made to test one question; most have no trained task.",
    projects: {
      "Predictive Processing": "Tests how the brain reacts when what it expects does not happen. Sequences of gratings are shown with rare unexpected changes (oddballs), in blocks with fixed or jittered timing, in closed-loop blocks where the stimulus moves with the mouse's running (and sometimes stops matching it: sensory–motor mismatch), and in open-loop replays of those blocks.",
      "Global/Local Oddball": "Tests predictive coding with sequences of gratings: a 'local' oddball breaks the pattern inside one sequence, a 'global' oddball breaks the pattern across sequences.",
      "Vision2Hippocampus": "Follows how visual information is transformed on the way from visual cortex to hippocampus, using simple moving stimuli and movies.",
    },
  },
};

// [pattern on the epoch name, what it means]
const PARTS = [
  [/50\/50 block/i, "Task trials in the first, unbiased block: the grating is as likely on the left as on the right."],
  [/left \d+% block/i, "Task trials in a block where the grating appears on the left in most trials. Block changes are not signalled: the mouse can only learn them from experience."],
  [/right \d+% block/i, "Task trials in a block where the grating appears on the right in most trials. Block changes are not signalled: the mouse can only learn them from experience."],
  [/two screens/i, "The task: gratings on the left and/or right screen; the mouse turns a wheel towards the stronger one (or keeps still if there is none) to earn water."],
  [/wheel task/i, "The task: the mouse turns a wheel to bring the grating to the centre and earns water when it is right."],
  [/passive replay/i, "Passive part: the task's stimuli (and tones, valve clicks, noise) are replayed while the mouse is not doing the task, so there is no reward."],
  [/· task$/i, "The active task: the mouse can earn water by licking after an image change."],
  [/^spont/i, "Spontaneous activity: a grey or dark screen with nothing happening, to see what the brain does on its own."],
  [/^task/i, "The task: the trials where the mouse makes choices and can earn water."],
  [/passive/i, "Passive part: stimuli are replayed while the mouse is not doing the task (no reward)."],
  [/gabor/i, "Receptive-field mapping: small Gabor patches flashed at many places on the screen, to find where on the screen each neuron 'looks'."],
  [/flash/i, "Full-screen flashes (white or black), about 250 ms each."],
  [/drifting.?gratings.?75|75.?repeats/i, "Drifting gratings in a few directions, repeated many times."],
  [/drifting.?gratings.?contrast|contrast/i, "Drifting gratings at many contrasts, to measure how responses grow with contrast."],
  [/drifting.?gratings/i, "Drifting gratings: moving stripes in 8 directions and 5 speeds, 2 s each, to measure direction and speed tuning."],
  [/static.?gratings/i, "Static gratings: still stripes at 6 orientations, 5 sizes and 4 phases, 250 ms each."],
  [/natural.?scenes/i, "Natural scenes: 118 photographs, 250 ms each, in random order."],
  [/natural.?movie.?one.?more|movie.?one.?more/i, "The 30-second 'movie one' clip, repeated many more times."],
  [/natural.?movie/i, "A natural movie clip (black-and-white film), repeated several times."],
  [/dot.?motion/i, "Moving dots at different speeds and directions."],
  [/natural.?images|images_/i, "Natural image sequence of the change-detection task (rewarded during the task, replayed passively afterwards)."],
  [/receptive|rf|sparse/i, "Receptive-field mapping."],
  [/mismatch/i, "Sensory–motor mismatch: the stimulus normally follows the mouse's running, but sometimes it does not."],
  [/control.?block/i, "Control block: the same kind of stimuli without the manipulation, for comparison."],
];

export function taskInfo(dataset, project = "") {
  const t = TASKS[dataset];
  if (!t) return null;
  const extra = project && t.projects?.[project];
  return { title: t.title, text: extra ? `${extra} ${t.text}` : t.text };
}

export function partInfo(name) {
  const n = String(name || "");
  for (const [re, text] of PARTS) if (re.test(n)) return text;
  return "";
}

// OpenScope sessions are labelled "<project> · Mouse …"
export function projectOf(label) {
  const m = String(label || "").match(/^([^·]+?) · Mouse /);
  return m ? m[1].trim() : "";
}
