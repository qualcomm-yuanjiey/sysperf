"""Importing a module registers its analyzers. Add new modules to this list."""
from . import sched, irq, freq, mem, block, nvme, gpu, kms, events  # noqa: F401
