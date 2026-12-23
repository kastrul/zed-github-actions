; Workflows with a `workflow_dispatch` trigger (see `tasks.json`). The task gets the
; file name through `env`, because Zed inserts variables into `command` unquoted,
; which would run a name such as `$(command).yml`.
;
; `on:` with a mapping
(document
  (block_node
    (block_mapping
      (block_mapping_pair
        key: (flow_node) @_on
        value: (block_node
          (block_mapping
            (block_mapping_pair
              key: (flow_node) @run))))))
  (#eq? @_on "on")
  (#eq? @run "workflow_dispatch")
  (#set! tag github-actions-dispatch))

; `on: workflow_dispatch`
(document
  (block_node
    (block_mapping
      (block_mapping_pair
        key: (flow_node) @_on
        value: (flow_node
          (plain_scalar) @run))))
  (#eq? @_on "on")
  (#eq? @run "workflow_dispatch")
  (#set! tag github-actions-dispatch))

; `on: [push, workflow_dispatch]`
(document
  (block_node
    (block_mapping
      (block_mapping_pair
        key: (flow_node) @_on
        value: (flow_node
          (flow_sequence
            (flow_node) @run)))))
  (#eq? @_on "on")
  (#eq? @run "workflow_dispatch")
  (#set! tag github-actions-dispatch))

; `on:` with a list
(document
  (block_node
    (block_mapping
      (block_mapping_pair
        key: (flow_node) @_on
        value: (block_node
          (block_sequence
            (block_sequence_item
              (flow_node) @run))))))
  (#eq? @_on "on")
  (#eq? @run "workflow_dispatch")
  (#set! tag github-actions-dispatch))

; Jobs. The extension has no task for this tag, so Zed only shows a button if the
; user adds one, for example to run the job with act.
(document
  (block_node
    (block_mapping
      (block_mapping_pair
        key: (flow_node) @_jobs
        value: (block_node
          (block_mapping
            (block_mapping_pair
              key: (flow_node) @run @job))))))
  (#eq? @_jobs "jobs")
  (#set! tag github-actions-job))
