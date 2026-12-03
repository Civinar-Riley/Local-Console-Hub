//! UI preference commands use app-managed state, never Session Core or YAML.

use tauri::State;

use crate::app::ui_preferences::{UiPreferences, UiPreferencesError, UiPreferencesState};

#[tauri::command(async)]
pub fn get_ui_preferences(
    state: State<'_, UiPreferencesState>,
) -> Result<UiPreferences, UiPreferencesError> {
    state.get()
}

#[tauri::command(async)]
pub fn save_ui_preferences(
    state: State<'_, UiPreferencesState>,
    preferences: UiPreferences,
) -> Result<UiPreferences, UiPreferencesError> {
    state.save(preferences)
}
