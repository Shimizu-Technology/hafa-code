# The browser's own number for a project it has not saved yet. It sends the same one on every try.
class AddClientKeyToProjects < ActiveRecord::Migration[8.1]
  def change
    add_column :projects, :client_key, :string
    add_index :projects, [ :user_id, :client_key ], unique: true
  end
end
