# EIP-001 contract samples

These are black-box clients. They use only `stdio-jsonl/0.1` and public opaque
references; they never inspect Ardour XML or `.headless_*` files.

```sh
env -u DISPLAY -u WAYLAND_DISPLAY python3 examples/contract_samples/run_contract_samples.py --binary build/headless_engine
env -u DISPLAY -u WAYLAND_DISPLAY python3 examples/contract_samples/minimal_r02.py --binary build/headless_engine
```

`run_contract_samples.py` checks seven contract paths: success, unavailable or
precondition, invalid input, execution failure, state uncertainty, `ENGINE_BUSY`
concurrency, and local range protection. The uncertainty case is a checked
response fixture because a real storage fault is not safe or deterministic to
inject in a normal regression run; callers must use the same recovery hint and
inspect disk state before retrying a write.
