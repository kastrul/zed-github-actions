; Top-level keys, such as `on` and `jobs`
(document
  (block_node
    (block_mapping
      (block_mapping_pair
        key: (flow_node) @name) @item)))

; Jobs
(document
  (block_node
    (block_mapping
      (block_mapping_pair
        key: (flow_node) @_jobs
        value: (block_node
          (block_mapping
            (block_mapping_pair
              key: (flow_node) @name) @item)))))
  (#eq? @_jobs "jobs"))

; Steps, by the step's first key. Each step has only one, so it's listed once.
;
; `- name: Build`
((block_mapping_pair
  key: (flow_node) @_steps
  value: (block_node
    (block_sequence
      (block_sequence_item
        (block_node
          (block_mapping
            .
            (block_mapping_pair
              key: (flow_node) @_key
              value: (flow_node) @name)))) @item)))
  (#eq? @_steps "steps")
  (#eq? @_key "name"))

; `name:` right after another key, such as `- id: build` or `- if: ...`
((block_mapping_pair
  key: (flow_node) @_steps
  value: (block_node
    (block_sequence
      (block_sequence_item
        (block_node
          (block_mapping
            .
            (block_mapping_pair
              key: (flow_node) @_first)
            .
            (block_mapping_pair
              key: (flow_node) @_key
              value: (_) @name)) @_step)) @item)))
  (#eq? @_steps "steps")
  (#not-eq? @_first "name")
  (#eq? @_key "name")
  (#match? @_step "^[^\\n]*[^\\n: \\t|>][ \\t]*\\n[ \\t]*name:"))

; Steps without a name: `- uses: actions/checkout@v5`
((block_mapping_pair
  key: (flow_node) @_steps
  value: (block_node
    (block_sequence
      (block_sequence_item
        (block_node
          (block_mapping
            .
            (block_mapping_pair
              key: (flow_node) @context
              value: (flow_node) @name)) @_step)) @item)))
  (#eq? @_steps "steps")
  (#not-eq? @context "name")
  (#not-match? @_step "^[^\\n]*[^\\n: \\t|>][ \\t]*\\n[ \\t]*name:"))

; Steps that start with a block: `- run: |`
((block_mapping_pair
  key: (flow_node) @_steps
  value: (block_node
    (block_sequence
      (block_sequence_item
        (block_node
          (block_mapping
            .
            (block_mapping_pair
              key: (flow_node) @name
              value: (block_node))) @_step)) @item)))
  (#eq? @_steps "steps")
  (#not-match? @_step "^[^\\n]*[^\\n: \\t|>][ \\t]*\\n[ \\t]*name:"))
