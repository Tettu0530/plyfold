//! The commands the window calls, grouped by what they work on. A command's name is its function's name, so
//! moving one between these modules does not change what the window invokes

pub(crate) mod comparisons;
pub(crate) mod git;
pub(crate) mod github;
pub(crate) mod local_files;
pub(crate) mod plugins;
pub(crate) mod profiles;
pub(crate) mod projects;
pub(crate) mod repos;
pub(crate) mod sessions;
pub(crate) mod settings;
pub(crate) mod skills;
pub(crate) mod workflows;
