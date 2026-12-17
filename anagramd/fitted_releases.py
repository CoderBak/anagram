FITTED_RELEASES = {"2026-11-28-400m-ettin_research", "2026-11-28-0.8b-qwen3.5_research"}


def labeled_character_bucket(counts):
    """Match inference.py at 3cddedc, including exact 10% and 80% boundaries."""
    human, assisted, generated = map(int, counts)
    total = human + assisted + generated
    scaled_ai = 5 * assisted + 10 * generated
    if scaled_ai <= total:
        return 0
    return 2 if scaled_ai >= 8 * total else 1
