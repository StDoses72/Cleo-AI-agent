# Swarm model selection

[Documentation](../README.en.md) · [简体中文](swarm-models.md) · [Swarm](swarm.en.md)

The planner chooses a model for each task from the available clients, your preferences, and local benchmark data. Adjust these under **Settings → Swarm**.

## Set reference models

1. Select **Refresh models** to read what each client account offers.
2. Under **Reference models**, choose the combinations the planner should consider.
3. Under **Prioritize**, choose quality, cost, or speed.
4. To tell apart reasoning efforts of one model, expand **Model tiers and benchmark matching** and mark them economy, balanced, or strong.

A [client and model named in `/swarm`](swarm.en.md#choose-the-client-and-model) takes precedence over these settings.

## Use Artificial Analysis data

Save an API key in the Artificial Analysis section of the same page and select **Refresh data**. The environment variable `ARTIFICIAL_ANALYSIS_API_KEY` also works and takes precedence over the saved key. Data is cached locally and planning reads the cache.

| Match | Meaning |
| --- | --- |
| `exact` | Model version, reasoning effort, and benchmark version all correspond |
| `family` | Benchmarks of a related model, useful as a general level |
| `unmatched` | No benchmark record; the model can still be chosen |

For an exact match, enter the actual model version under **Model tiers and benchmark matching**, then choose and confirm the record with the same reasoning effort.

## Command line

From a source environment, see the reference information the planner sees:

```sh
python -m cleo.routing --parent PARENT_SESSION_ID reference
python -m cleo.routing benchmark-status
```

Refresh candidate models, update benchmark data, or import an offline snapshot:

```sh
python -m cleo.routing --parent PARENT_SESSION_ID candidates --refresh
python -m cleo.routing benchmark-refresh
python -m cleo.routing benchmark-import path/to/snapshot.json
```
