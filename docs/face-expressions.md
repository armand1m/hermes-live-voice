# Face expression experiment

The browser head has named poses that move the brows, lids, eyes, mouth, jaw,
and head tilt through springs. Open the developer panel on the voice page and
use the **expressions** row to pin a pose while tuning it. **auto** returns to
live events; the panel's `face` readout and the canvas's `data-expression`
attribute show the selected pose.

| Pose | Current trigger |
| --- | --- |
| curious | ready and idle for more than 2 seconds, or a question at the end of an assistant reply |
| excited | successful task completion or an enthusiastic reply cue |
| frustrated | assistant explicitly says it feels frustrated; also available in the developer panel |
| motivated | tool/background work, or a positive reply cue |
| hyperfocused | thinking for more than 1.5 seconds, including sustained response activity |
| sleepy | ready and inactive for more than 90 seconds |
| concerned | an apologetic reply cue or a reply to a user LAYA reads as upset |
| uncertain | thinking for more than 14 seconds or an uncertain reply cue |

Listening, ordinary speech, and early thinking retain their existing attentive,
speaking, and processing poses. Event pulses blend with the current pose;
errors temporarily take priority. Reduced motion keeps the state changes while
removing wandering gaze.

LAYA classifies the **user's** latest utterance. The browser asks `/v1/metrics`
for its own live session and uses a fresh frustrated, stressed, or confused
reading to soften the assistant's speaking face to `concerned`. The graded
frustration score also triggers this at 1.5/3, because it was more reliable
than the mood word in the initial labeled replay. A happy reading selects
`motivated`. Readings expire after three minutes or clear when the session
has no reading. This is a cue for how to address the user, not a measurement
of what the assistant feels.

The remaining automatic choices come from observable events and short text
cues. Reply cues can begin during streaming text and hold through short replies.
To test model-attributed assistant affect, collect labeled examples of
assistant replies and compare a separate LAYA classification against those
labels before allowing it to override the event-driven face. The current
user-mood shadow questions do not answer that question.
