"""Summarize a social-scroll-trace.ps1 capture using Perfetto's Python API."""

import argparse
import csv
import json
import re
from collections import Counter
from math import ceil
from pathlib import Path


def query_rows(processor, sql):
    return [row.__dict__ for row in processor.query(sql)]


def graphics_stages(report):
    profile_lines = []
    for section in report.split("---PROFILEDATA---"):
        lines = section.strip().splitlines()
        if lines and lines[0].startswith("Flags,"):
            profile_lines.extend(csv.DictReader(lines))

    stages = {
        "vsync_to_callback": ("IntendedVsync", "FrameStartTime"),
        "main_before_draw": ("FrameStartTime", "DrawStart"),
        "draw_recording": ("DrawStart", "SyncQueued"),
        "wait_for_render_thread": ("SyncQueued", "SyncStart"),
        "render_thread_sync": ("SyncStart", "IssueDrawCommandsStart"),
        "command_submission": ("IssueDrawCommandsStart", "SwapBuffers"),
        "submit_to_gpu_completion": ("CommandSubmissionCompleted", "GpuCompleted"),
    }
    samples = {name: [] for name in stages}
    deadline_stage = Counter()
    missed = []
    for frame in profile_lines:
        if frame["Flags"] != "0":
            continue
        values = {key: int(value) for key, value in frame.items() if key and value}
        # Some Android releases print these column names in reverse FrameInfoIndex order.
        if values["FrameStartTime"] < values["FrameInterval"]:
            values["FrameStartTime"], values["FrameInterval"] = (
                values["FrameInterval"], values["FrameStartTime"]
            )
        for name, (start, end) in stages.items():
            if 0 < values[start] <= values[end] < 2**63 - 1:
                samples[name].append((values[end] - values[start]) / 1e6)
        deadline = values["FrameDeadline"]
        if not 0 < deadline < values["FrameCompleted"] < 2**63 - 1:
            continue
        milestones = (
            ("before_callback", "FrameStartTime"),
            ("main_before_draw", "DrawStart"),
            ("draw_recording", "SyncQueued"),
            ("wait_for_render_thread", "SyncStart"),
            ("render_thread_sync", "IssueDrawCommandsStart"),
            ("command_submission", "CommandSubmissionCompleted"),
        )
        remaining = "gpu_completion" if deadline < values["GpuCompleted"] else "buffer_completion"
        phase = next((name for name, end in milestones if deadline < values[end]), remaining)
        deadline_stage[phase] += 1
        missed.append({
            "vsync_id": values["FrameTimelineVsyncId"],
            "remaining_phase": phase,
            "overdue_ms": round((values["FrameCompleted"] - deadline) / 1e6, 2),
        })

    return {
        "rolling_history_frames": len(profile_lines),
        "deadline_stage": deadline_stage,
        "missed_frames": missed,
        "stage_ms": {
            name: {
                "samples": len(values),
                "p95": round(sorted(values)[ceil(len(values) * 0.95) - 1], 2),
            }
            for name, values in samples.items() if values
        },
    }


def summarize(processor):
    return {
        "frames": query_rows(processor, """
            SELECT
              count(*) AS frames,
              sum(actual.jank_type GLOB '*App Deadline Missed*') AS app_deadline_missed,
              sum(actual.present_type = 'Late Present') AS late_present,
              sum(actual.present_type = 'Dropped Frame') AS dropped,
              round(percentile(actual.dur, 50) / 1e6, 2) AS p50_ms,
              round(percentile(actual.dur, 95) / 1e6, 2) AS p95_ms,
              round(percentile(actual.dur, 99) / 1e6, 2) AS p99_ms,
              round(percentile(expected.dur, 50) / 1e6, 2) AS median_frame_budget_ms
            FROM boop_frames AS actual
            LEFT JOIN expected_frame_timeline_slice AS expected
              ON expected.upid = actual.upid
              AND expected.surface_frame_token = actual.surface_frame_token
        """),
        "jank_types": query_rows(processor, """
            SELECT jank_type, present_type, count(*) AS frames
            FROM boop_frames
            GROUP BY jank_type, present_type ORDER BY frames DESC
        """),
        "missed_frames": query_rows(processor, """
            SELECT actual.surface_frame_token AS token, actual.display_frame_token AS display_token,
              actual.ts as start_ns, actual.dur as duration_ns,
              expected.ts + expected.dur AS deadline_ns,
              actual.jank_type, actual.present_type
            FROM boop_frames AS actual
            LEFT JOIN expected_frame_timeline_slice AS expected
              ON expected.upid = actual.upid
              AND expected.surface_frame_token = actual.surface_frame_token
            WHERE actual.jank_type != 'None'
            ORDER BY actual.ts
        """),
        "cpu": query_rows(processor, """
            WITH scheduled_time AS (
              SELECT thread.name AS thread,
                min(sched.ts + sched.dur, workload.end_ts) - max(sched.ts, workload.start_ts) AS ns,
                workload.end_ts - workload.start_ts AS interval_ns
              FROM sched JOIN thread USING (utid) JOIN process USING (upid)
              CROSS JOIN workload
              WHERE process.upid IN (SELECT upid FROM boop_frames) AND sched.dur > 0
                AND sched.ts < workload.end_ts AND sched.ts + sched.dur > workload.start_ts
            )
            SELECT thread, round(sum(ns) / 1e6, 2) AS ms,
              round(100.0 * sum(ns) / max(interval_ns), 1) AS percent_of_one_core
            FROM scheduled_time GROUP BY thread ORDER BY ms DESC LIMIT 25
        """),
        "slices": query_rows(processor, """
            SELECT thread.name AS thread, slice.name AS section, count(*) AS calls,
              round(sum(slice.dur) / 1e6, 2) AS wall_ms
            FROM slice JOIN thread_track ON slice.track_id = thread_track.id
            JOIN thread USING (utid) JOIN process USING (upid)
            CROSS JOIN workload
            WHERE process.upid IN (SELECT upid FROM boop_frames) AND slice.dur > 0
              AND slice.ts >= workload.start_ts AND slice.ts + slice.dur <= workload.end_ts
            GROUP BY thread.name, slice.name ORDER BY wall_ms DESC LIMIT 60
        """),
        "trace_errors": query_rows(processor, """
            SELECT name, value FROM stats
            WHERE severity IN ('error', 'data_loss') AND value != 0
        """),
        "instrumentation": query_rows(processor, """
            SELECT slice.name AS section, count(*) AS calls,
              round(sum(slice.dur) / 1e6, 2) AS total_ms,
              round(percentile(slice.dur, 95) / 1e6, 3) AS p95_ms
            FROM slice CROSS JOIN workload
            WHERE slice.name GLOB 'Boop/*' AND slice.dur > 0
              AND slice.ts >= workload.start_ts AND slice.ts + slice.dur <= workload.end_ts
            GROUP BY slice.name ORDER BY total_ms DESC
        """),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    # Gfxinfo records the monotonic time of the reset immediately before the flings.
    frame_report = (args.directory / "frames.txt").read_text(encoding="utf-8-sig")
    start = int(frame_report.split("Stats since: ", 1)[1].split("ns", 1)[0])
    output = {"graphics_stages": graphics_stages(frame_report)}
    jank = re.search(r"^Janky frames: (\d+) \(([\d.]+)%\)", frame_report, re.MULTILINE)
    rendered = re.search(r"^Total frames rendered: (\d+)", frame_report, re.MULTILINE)
    if jank and rendered:
        output["gfxinfo"] = {
            "frames": int(rendered[1]),
            "janky_frames": int(jank[1]),
            "janky_percent": float(jank[2]),
        }
    output["memory"] = {}
    for step in ("before", "after"):
        path = args.directory / f"memory-{step}.txt"
        if not path.exists():
            continue
        memory = path.read_text(encoding="utf-8-sig")
        totals = re.search(r"TOTAL PSS:\s+(\d+)\s+TOTAL RSS:\s+(\d+)", memory)
        if totals:
            output["memory"][step] = {
                "pss_mib": round(int(totals[1]) / 1024, 1),
                "rss_mib": round(int(totals[2]) / 1024, 1),
            }
    trace = args.directory / "scroll.pftrace"
    if not trace.exists():
        print(json.dumps(output, indent=2))
        return
    from perfetto.trace_processor import TraceProcessor

    workload = json.loads((args.directory / "workload.json").read_text(encoding="utf-8-sig"))
    process_id = int(workload["processId"])
    with TraceProcessor(trace=str(trace)) as processor:
        # FrameTimeline timestamps are in the trace clock (Android BOOTTIME).
        clock = next(iter(processor.query(f"""
            SELECT ts + {start} - clock_value AS start_ts
            FROM clock_snapshot WHERE clock_name = 'MONOTONIC'
            ORDER BY abs(clock_value - {start}) LIMIT 1
        """)), None)
        if clock is None:
            raise SystemExit("Trace lacks the clock snapshot needed to align gfxinfo.")
        start_ts = clock.start_ts
        processor.query(f"""
            CREATE PERFETTO TABLE boop_frames AS
            SELECT frame.* FROM actual_frame_timeline_slice AS frame JOIN process USING (upid)
            WHERE process.pid = {process_id}
              AND frame.layer_name GLOB '*MainActivity*'
              AND frame.ts >= {start_ts} AND frame.dur > 0
        """)
        if not next(iter(processor.query("SELECT count(*) AS n FROM boop_frames"))).n:
            raise SystemExit("Trace has no Boop MainActivity frames in the workload.")
        processor.query(f"""
            CREATE PERFETTO TABLE workload AS
            SELECT {start_ts} AS start_ts, max(ts + dur) AS end_ts FROM boop_frames
        """)
        output.update(summarize(processor))
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
