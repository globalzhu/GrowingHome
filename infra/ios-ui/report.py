#!/usr/bin/env python3
"""Produce a shareable summary without device IDs, account inputs or screenshots."""
import json
import statistics
import subprocess
import sys

def result(command):
    output = subprocess.check_output(["xcrun","xcresulttool","get","test-results",command,"--path",sys.argv[1]])
    return json.loads(output)

summary = result("summary")
print("Result:", summary.get("result", "unknown"))
for key in ("passedTests","failedTests","skippedTests","totalTestCount"):
    if key in summary:
        print(key, summary[key])
for test in result("metrics"):
    for run in test["testRuns"]:
        for m in run["metrics"]:
            points = m.get("measurements",[])
            if not points or not all(isinstance(i,(int,float)) for i in points):
                continue
            print(test["testIdentifier"], m["displayName"], "n", len(points),
                  "mean", round(statistics.mean(points),4),
                  "range", (round(min(points),4),round(max(points),4)), m["unitOfMeasurement"])
