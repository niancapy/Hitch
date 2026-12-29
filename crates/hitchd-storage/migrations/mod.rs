pub const MIGRATIONS: [&str; 12] = [
    include_str!("0001_initial.sql"),
    include_str!("0002_ext_pty_and_surface_mode.sql"),
    include_str!("0003_m4_orchestrator_arena.sql"),
    include_str!("0004_api_cost_micros.sql"),
    include_str!("0005_m5_board_bots_takeovers.sql"),
    include_str!("0006_lody_resilience_and_queue.sql"),
    include_str!("0007_thread_permission_mode.sql"),
    include_str!("0008_drop_arena.sql"),
    include_str!("0009_bot_device_bindings.sql"),
    include_str!("0010_needs_you_proposals.sql"),
    include_str!("0011_bot_groups.sql"),
    include_str!("0012_item81_drop_board_and_permission_modes.sql"),
];
