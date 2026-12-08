// Identifies the fixed privilege and resource wrapper used by the worker

export const guestPrefix = [
  "/usr/bin/prlimit", "--nproc=64:64", "--nofile=128:128", "--fsize=134217728:134217728", "--core=0:0", "--cpu=30:30", "--",
  "/usr/bin/setpriv", "--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all", "--reuid=1000", "--regid=1000", "--clear-groups", "--no-new-privs", "--",
] as const;
