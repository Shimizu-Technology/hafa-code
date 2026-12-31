module Api
  module V1
    class ProjectSharesController < ApplicationController
      MAX_FILES = Project::MAX_FILES
      MAX_FILE_BYTES = 500_000
      MAX_TOTAL_BYTES = Project::MAX_TOTAL_CONTENT_BYTES
      SHARE_TTL = 30.days

      def create
        organization = classroom_share_organization
        return if performed?
        return render_rate_limited if share_rate_limited?

        snapshot = normalized_snapshot
        attempts = 0

        begin
          share = ProjectShare.new(
            title: snapshot.fetch(:title),
            kind: snapshot.fetch(:kind),
            snapshot: snapshot,
            expires_at: SHARE_TTL.from_now
          )

          if share.save
            audit_event!(
              "project.share_created",
              organization: organization,
              target: share,
              metadata: { kind: share.kind }
            ) if organization
            render json: { share: share_json(share) }, status: :created
            ExpiredData.clean_up_daily
          else
            render json: { errors: share.errors.full_messages }, status: :unprocessable_entity
          end
        rescue ActiveRecord::RecordNotUnique
          attempts += 1
          retry if attempts < 3

          render json: { errors: [ "Could not create a unique share link" ] }, status: :unprocessable_entity
        end
      rescue ActionController::ParameterMissing, ArgumentError => e
        render json: { errors: [ e.message ] }, status: :unprocessable_entity
      end

      def show
        share = ProjectShare
          .where("expires_at IS NULL OR expires_at > ?", Time.current)
          .find_by!(token: params[:token])
        render json: { share: share_json(share) }
      rescue ActiveRecord::RecordNotFound
        render json: { error: "Share not found" }, status: :not_found
      end

      private

      def classroom_share_organization
        return nil if params[:organization_id].blank?

        unless ActiveModel::Type::Boolean.new.cast(ENV["ALLOW_ORGANIZATION_EXTERNAL_SHARING"])
          render json: { errors: [ "External snapshot sharing is disabled for classroom projects" ] }, status: :unprocessable_entity
          return nil
        end

        authenticate_user!
        return nil if performed?

        current_user.admin? ?
          Organization.find(params[:organization_id]) :
          current_user.organizations.find(params[:organization_id])
      end

      def share_rate_limited?
        ApiRateLimit.exceeded?("share-create:#{request.remote_ip}", limit: 60, period: 1.hour)
      end

      def render_rate_limited
        render json: { error: "Too many share links created. Please try again later." }, status: :too_many_requests
      end

      def normalized_snapshot
        title = params.require(:title).to_s.strip
        kind = params.require(:kind).to_s
        files = params.require(:files)
        entry_path = params[:entry_path].to_s.strip
        raise ArgumentError, "Title is required" if title.blank?
        raise ArgumentError, "Unsupported project type" unless Project::KINDS.include?(kind)
        raise ArgumentError, "At least one file is required" unless files.is_a?(Array) && files.any?
        raise ArgumentError, "Too many files" if files.length > MAX_FILES

        normalized_files = files.each_with_index.filter_map do |file, index|
          next unless file.respond_to?(:to_unsafe_h)

          permitted = ActionController::Parameters.new(file.to_unsafe_h).permit(:path, :language, :content, :position)
          path = permitted[:path].to_s.strip
          language = permitted[:language].to_s
          content = permitted[:content].to_s
          next if path.blank?
          raise ArgumentError, "Unsupported file language" unless ProjectFile::LANGUAGES.include?(language)
          raise ArgumentError, "File content is too large" if content.bytesize > MAX_FILE_BYTES
          validator = ProjectFile.new(path: path, language: language, content: content, position: permitted[:position] || index)
          unless validator.valid?
            path_errors = validator.errors.full_messages.grep(/\APath /)
            raise ArgumentError, path_errors.first if path_errors.any?
          end

          {
            path: path,
            language: language,
            content: content,
            position: permitted[:position] || index
          }
        end

        raise ArgumentError, "At least one valid file is required" if normalized_files.empty?
        raise ArgumentError, "Project source is too large" if normalized_files.sum { |file| file.fetch(:content).bytesize } > MAX_TOTAL_BYTES
        raise ArgumentError, "File paths must be unique" if normalized_files.map { |file| file.fetch(:path) }.uniq.length != normalized_files.length
        entry_path = normalized_files.first.fetch(:path) if entry_path.blank?
        raise ArgumentError, "Entry path must match a project file" unless normalized_files.any? { |file| file.fetch(:path) == entry_path }

        {
          title: title,
          kind: kind,
          entryPath: entry_path,
          files: normalized_files
        }
      end

      def share_json(share)
        {
          token: share.token,
          title: share.title,
          kind: share.kind,
          created_at: share.created_at,
          expires_at: share.expires_at,
          snapshot: share.snapshot
        }
      end
    end
  end
end
