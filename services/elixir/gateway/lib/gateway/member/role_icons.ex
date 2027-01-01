defmodule Intercord.Gateway.Member.RoleIcons do
  @moduledoc """
  The icons of roles: a picture, named by its hash, or one Unicode emoji.

  Everybody sees them with the roles. A worker from before them sends none, so the
  gateway asks for them only if the worker has said that it can.
  """

  alias Intercord.Gateway.{CommunityIcon, MemberStore}

  @doc "Whether to ask the worker for icons."
  def ask?, do: MemberStore.expressions?() == true

  @doc "A command that lists roles, with the question for their icons."
  def asking(command, true), do: Map.put(command, :roleIcons, true)
  def asking(command, false), do: command

  @doc """
  The roles without their icons, for the checks that are older than icons, or nil
  if an icon is not in order. `emoji` is the name that the command has for it.
  """
  def without(roles, _, false), do: roles

  def without(roles, emoji, true) when is_list(roles) do
    if Enum.all?(roles, &sound?(&1, emoji)), do: Enum.map(roles, &Map.drop(&1, ["icon", emoji]))
  end

  def without(_, _, _), do: nil

  defp sound?(%{"icon" => icon} = role, emoji) when is_map_key(role, emoji) do
    emoji = role[emoji]
    (is_nil(icon) or is_nil(emoji)) and (is_nil(icon) or CommunityIcon.hash?(icon)) and (is_nil(emoji) or emoji?(emoji))
  end

  defp sound?(_, _), do: false

  # The worker knows which emoji there are.
  defp emoji?(text),
    do: is_binary(text) and byte_size(text) in 2..64 and String.valid?(text) and not String.match?(text, ~r/[\x00-\x1f]/)
end
