"""Fit a robust baseline and empirical transition ranks using an earlier training window."""

from collections import Counter, defaultdict
from itertools import pairwise
from statistics import median

from prediction_agent import initial
from security_foundation import outbound


def neural_transitions(sequences, epochs=60):
    """Train a small next-phase classifier and export the transition table only."""
    import torch
    from torch import nn

    pairs = [p for seq in sequences.values() for p in pairwise(seq)]
    if not pairs:
        raise ValueError("训练窗口中没有同一活动的连续观测")
    labels = sorted({x for pair in pairs for x in pair})
    if len(labels) < 2:
        raise ValueError("至少需要两个不同阶段")
    torch.manual_seed(17)
    torch.set_num_threads(1)
    n = len(labels)
    x, y = torch.tensor([[labels.index(a), labels.index(b)] for a, b in pairs]).T
    model = nn.Sequential(nn.Embedding(n, 8), nn.Linear(8, 12), nn.Tanh(), nn.Linear(12, n))
    opt = torch.optim.Adam(model.parameters(), lr=0.03)
    for _ in range(epochs):
        opt.zero_grad()
        loss = nn.functional.cross_entropy(model(x), y)
        loss.backward()
        opt.step()
    with torch.no_grad():
        scores = model(torch.arange(n)).softmax(1).tolist()
    return {a: dict(zip(labels, scores[i])) for i, a in enumerate(labels) if a in {p[0] for p in pairs}}


def fit(batch, neural=False):
    transitions = defaultdict(Counter)
    sequences = defaultdict(list)
    sizes = []
    for e in batch.select(batch.cutoff):
        phase = initial(e)
        if outbound(e):
            phase = "external-flow"
            sizes.append(e.bytes)
        if e.source == "audit" and e.type == "role.used":
            phase = "role-use"
        sequences[e.group].append(phase or "other")
    for seq in sequences.values():
        for left, right in pairwise(seq):
            transitions[left][right] += 1
    center = median(sizes) if sizes else 0
    counts = {
        left: {right: n / counts.total() for right, n in counts.items()}
        for left, counts in transitions.items()
    }
    return {
        "tenant": batch.scope.tenant,
        "trainedThrough": batch.cutoff,
        "method": "torch" if neural else "frequency",
        "volume": {"median": center, "mad": median(abs(x - center) for x in sizes)}
        if len(sizes) >= 5
        else {},
        "transitions": neural_transitions(sequences) if neural else counts,
    }
