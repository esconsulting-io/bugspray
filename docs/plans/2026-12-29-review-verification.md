# Bugspray review verification initiative

Make each review requirement independently verifiable. Use Drilling Watch at
`0570258` as the first regression fixture. Keep the application and published
requirements fixed when comparing capture methods. Record evidence completeness
separately from the verdict. A complete example can still fail or need review.

| Order | Improvement | Acceptance check |
| --- | --- | --- |
| 1 | Collect table headers and chart panels | AC-265 receives every visible column label in the selected table. Each chart review receives its own title, context and image. Missing or ambiguous targets produce actionable errors. |
| 2 | Align probe versions | Run AC-028 and AC-031 with the distributed plugin against the active server. Both accept supported observations. Unsupported versions report the mismatch and the supported version without reinterpreting measurements. |
| 3 | Make requirements conditional | Check selection, deletion and independent row actions against declared capabilities and rendered controls. A missing required feature must remain a finding. Test both present and absent controls. |
| 4 | Verify controls and retained state | Inspect ActionBar controls and accessible names in both modes. Exercise keyboard toggling and companion navigation. Compare focus, object, position, settings and playback before and after. |
| 5 | Measure layout | Collect browser geometry for field, group and section gaps on desktop and phone. Test known compliant and deliberately incorrect fixtures. |
| 6 | Split compound requirements | Evaluate copy, pending state, request count and recovery separately. Preserve the original requirement and identify the specific unresolved assertion. |

## First improvement

Use one loaded table or grid per example and one chart per review bundle.
The image contract currently shares images between examples, so combining
charts could pair a title with the wrong image. Use only approved shareable
fixtures. Keep row content out of column-header evidence.

The first Drilling Watch run collected six Saved reports headers and three
telemetry panels. The table rule passed. The chart judge remained uncertain
about applicability for Pressure and returned not applicable for Flow and
Kick probability. Review those applicability decisions in step 3. No chart
received a pass merely because an image was present.
