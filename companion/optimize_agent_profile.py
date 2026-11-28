"""Compile a Kapron prompt profile with DSPy and evaluate it on held-out tasks."""
import argparse
import json
from pathlib import Path

import dspy


def load_examples(path):
    raw = json.loads(path.read_text(encoding="utf-8"))
    for row in raw:
        task, answer, checks = row["task"], row["answer"], row["checks"]
        if not (0 < len(task) <= 900 and 0 < len(answer) <= 1200 and checks and
                all(check.strip() for check in checks)):
            raise ValueError("Each example needs a task, a short target answer and nonempty checks.")
    return [dspy.Example(**row).with_inputs("task") for row in raw]


def metric(example, prediction, trace=None):
    answer = prediction.answer.casefold()
    return all(check.casefold() in answer for check in example.checks)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--family", required=True, choices=["coding", "research", "analysis", "writing", "general"])
    parser.add_argument("--model", required=True, help="DSPy provider/model ID")
    parser.add_argument("--api-base", help="OpenAI-compatible base URL for your configured provider")
    parser.add_argument("--instruction", required=True)
    parser.add_argument("--train", required=True, type=Path)
    parser.add_argument("--validation", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    instruction = args.instruction.strip()
    if not 0 < len(instruction) <= 2000:
        parser.error("Provide up to 2,000 characters of instructions.")
    train, validation = load_examples(args.train), load_examples(args.validation)
    normalize = lambda example: " ".join(example.task.casefold().split())
    if len(train) < 2 or len(validation) < 2 or {normalize(row) for row in train} & {normalize(row) for row in validation}:
        parser.error("Supply at least two distinct training and validation examples with disjoint prompts.")

    config = {"api_base": args.api_base} if args.api_base else {}
    dspy.configure(lm=dspy.LM(args.model, **config))
    signature = dspy.Signature("task -> answer", instruction)

    class Program(dspy.Module):
        def __init__(self):
            super().__init__()
            self.answer = dspy.Predict(signature)

        def forward(self, task):
            return self.answer(task=task)

    baseline = Program()
    optimizer = dspy.BootstrapFewShot(metric=metric, max_bootstrapped_demos=2, max_labeled_demos=2)
    optimized = optimizer.compile(Program(), trainset=train)
    baseline_score = sum(metric(row, baseline(task=row.task)) for row in validation)
    optimized_score = sum(metric(row, optimized(task=row.task)) for row in validation)
    print(f"Held-out checks passed: baseline {baseline_score}/{len(validation)}, optimized {optimized_score}/{len(validation)}")
    if optimized_score < baseline_score:
        raise SystemExit("Validation regressed. No profile written.")
    profile = {"format": "kapron-dspy-v1", "family": args.family, "instruction": instruction, "examples": [
        {"task": demo.task[:900], "answer": demo.answer[:1200]}
        for demo in optimized.answer.demos[:4] if demo.get("task") and demo.get("answer")
    ]}
    with args.output.open("x", encoding="utf-8") as handle:
        json.dump(profile, handle, ensure_ascii=False, indent=2)
        handle.write("\n")


if __name__ == "__main__":
    main()
