"""Entry point for the prototype. Run from this folder: python3 main.py"""
from src.params import ASSUMPTIONS_FILE, CST_FILE, load_params


def main() -> None:
    params = load_params()
    if not params:
        print(f"No parameters yet. Add CST values to {CST_FILE}")
        print(f"and our own assumptions to {ASSUMPTIONS_FILE}.")
        return
    print(f"{'origin':<11} {'name':<32} {'value':>12}  unit")
    for p in sorted(params.values(), key=lambda p: (p.origin, p.name)):
        print(f"{p.origin:<11} {p.name:<32} {p.value:>12g}  {p.unit}")

#this ist just a git commit test

if __name__ == "__main__":
    main()
