#!/usr/bin/env python3
"""Review LAYA UX shadow coverage and evaluate explicitly labeled examples."""
import argparse
import collections
import json
import pathlib


def read_rows(path):
    with pathlib.Path(path).expanduser().open() as source:
        for number, line in enumerate(source, 1):
            if not line.strip():
                continue
            try:
                yield json.loads(line)
            except json.JSONDecodeError as error:
                raise SystemExit(f"Invalid JSON at {path}:{number}: {error}") from error


def percentile(values, fraction):
    values = sorted(values)
    return values[round((len(values) - 1) * fraction)] if values else None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("log", help="Path to ux.jsonl (include .1 separately to review older rows)")
    parser.add_argument("--export-labels", help="Create a new JSONL labeling sheet; refuses to overwrite")
    parser.add_argument("--labels", help="JSONL sheet with per-question labels filled in")
    parser.add_argument("--threshold", type=float, default=0.5, help="Exploratory yes/no cutoff; default 0.5 is not calibrated")
    args = parser.parse_args()
    if not 0 <= args.threshold <= 1:
        parser.error("--threshold must be between 0 and 1")
    rows = list(read_rows(args.log))
    if args.export_labels:
        # Blind review: omit the model's predictions from the labeling sheet.
        with pathlib.Path(args.export_labels).expanduser().open("x") as output:
            for row in rows:
                if row["status"] != "answered":
                    continue
                output.write(json.dumps({"id": row["id"], "kind": row["kind"], "state": json.loads(row["state"]),
                                         "labels": {key: None for key in row["questions"]}}, ensure_ascii=False) + "\n")
    labels = {row["id"]: row.get("labels", {}) for row in read_rows(args.labels)} if args.labels else {}
    for kind in ("repair", "expression", "task_triage"):
        group = [row for row in rows if row["kind"] == kind]
        statuses = dict(collections.Counter(row["status"] for row in group))
        latency = [row["latencyMs"] for row in group if row.get("latencyMs") is not None]
        queue = [row["queueMs"] for row in group]
        print(f"{kind}: rows={len(group)} statuses={statuses} latency_ms_p50={percentile(latency, .5)} "
              f"latency_ms_p95={percentile(latency, .95)} queue_ms_p95={percentile(queue, .95)}")
        samples = collections.defaultdict(list)
        for row in group:
            if row["status"] != "answered":
                continue
            for key, truth in labels.get(row["id"], {}).items():
                if truth is None or key not in row["questions"]:
                    continue
                answer = row["answers"][key]
                if row["questions"][key]["type"] == "choice":
                    choices = row["questions"][key]["criteria"]
                    if not isinstance(truth, str) or truth not in choices:
                        raise SystemExit(f"Invalid expression label for {row['id']}: {truth}")
                    samples[key].append((truth, answer["choice"]))
                else:
                    if type(truth) is not bool:
                        raise SystemExit(f"Use true/false for {row['id']}:{key}")
                    samples[key].append((truth, answer["noul"] >= args.threshold))
        for key, pairs in samples.items():
            correct = sum(truth == prediction for truth, prediction in pairs)
            print(f"  {key}: labeled={len(pairs)} accuracy={correct / len(pairs):.3f}")
            if kind == "expression":
                print(f"    confusion={dict(collections.Counter(f'{truth}->{prediction}' for truth, prediction in pairs))}")
            else:
                tp = sum(truth and prediction for truth, prediction in pairs)
                fp = sum(not truth and prediction for truth, prediction in pairs)
                fn = sum(truth and not prediction for truth, prediction in pairs)
                precision = round(tp / (tp + fp), 3) if tp + fp else None
                recall = round(tp / (tp + fn), 3) if tp + fn else None
                print(f"    positives={sum(truth for truth, _ in pairs)} threshold={args.threshold} "
                      f"precision={precision} recall={recall} false_positives={fp} false_negatives={fn}")
    if not labels:
        print("No labels loaded; coverage and latency do not establish prediction accuracy.")


if __name__ == "__main__":
    main()
